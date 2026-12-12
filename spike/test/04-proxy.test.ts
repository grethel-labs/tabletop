// Spike check 4: two tables behind one origin keep separate sessions; WebSockets survive idle.
import { test } from "node:test";
import assert from "node:assert/strict";
import { io } from "socket.io-client";
import { startTable, type TableProcess } from "../lib/foundry.ts";
import { installSystem, createWorld, linkWorld, unlinkWorld } from "../lib/world.ts";
import { writeUsers, userId } from "../lib/users.ts";
import { startProxy } from "../proxy.ts";

const ORIGIN = "http://127.0.0.1:8080";

// A small browser-like cookie jar: keyed by name and path, sends the longest path first.
class Jar {
  #cookies = new Map<string, { name: string; value: string; path: string }>();
  take(res: Response): void {
    for (const line of res.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(";").map((s) => s.trim());
      const [name, value] = [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)];
      const path = attrs.find((a) => a.toLowerCase().startsWith("path="))?.slice(5) ?? "/";
      this.#cookies.set(`${name}|${path}`, { name, value, path });
    }
  }
  header(url: string): string {
    const path = new URL(url).pathname;
    return [...this.#cookies.values()]
      .filter((c) => path === c.path.replace(/\/$/, "") || path.startsWith(c.path.endsWith("/") ? c.path : `${c.path}/`))
      .sort((a, b) => b.path.length - a.path.length)
      .map((c) => `${c.name}=${c.value}`)
      .join("; ");
  }
  async fetch(url: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    const cookie = this.header(url);
    if (cookie) headers.set("cookie", cookie);
    const res = await fetch(url, { ...init, headers, redirect: "manual" });
    this.take(res);
    return res;
  }
}

async function joinThroughProxy(jar: Jar, n: number, name: string, password: string): Promise<void> {
  const res = await jar.fetch(`${ORIGIN}/play/${n}/join`, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ action: "join", userId: userId(name), password }).toString(),
  });
  assert.equal(res.status, 200, `join table ${n}: ${res.status} ${await res.text()}`);
}

test("one browser keeps a session on both tables, and an idle WebSocket stays open", { timeout: 180_000 }, async () => {
  await installSystem("release-6.1.2");
  const tables: TableProcess[] = [];
  for (const [n, id] of [[1, "spike-a"], [2, "spike-b"]] as const) {
    const world = await createWorld(id, id);
    await writeUsers(world, [{ id: userId("alice"), name: "alice", role: 4, password: `pw-${n}` }]);
    await linkWorld(n, id);
    tables.push(await startTable(n, { world: id }));
  }
  const proxy = await startProxy({ passwords: { alice: { 1: "pw-1", 2: "pw-2" } } });
  try {
    // The portal's way in: it joins server-side and hands the session to the browser.
    const handed = new Jar();
    const handoff = await handed.fetch(`${ORIGIN}/handoff/1/alice`);
    assert.equal(handoff.status, 302, `handoff answered ${handoff.status}`);
    assert.equal(handoff.headers.get("location"), "/play/1/game");
    assert.match(handoff.headers.getSetCookie().join("\n"), /^session=[^;]+;.*Path=\/play\/1\//m);
    assert.equal((await handed.fetch(`${ORIGIN}/play/1/game`)).status, 200, "handed-off session did not open the game");

    const jar = new Jar();
    await joinThroughProxy(jar, 1, "alice", "pw-1");
    await joinThroughProxy(jar, 2, "alice", "pw-2");
    for (const n of [1, 2]) {
      const game = await jar.fetch(`${ORIGIN}/play/${n}/game`);
      assert.equal(game.status, 200, `table ${n} game: ${game.status} ${game.headers.get("location") ?? ""}`);
    }

    const socket = io(ORIGIN, {
      path: "/play/1/socket.io",
      transports: ["websocket"],
      upgrade: false,
      reconnection: false,
      extraHeaders: { cookie: jar.header(`${ORIGIN}/play/1/game`), origin: ORIGIN },
    });
    try {
      await new Promise<void>((ok, fail) => {
        socket.once("connect", () => ok());
        socket.once("connect_error", (e) => fail(e));
      });
      let dropped = "";
      socket.once("disconnect", (reason) => (dropped = reason));
      await new Promise((r) => setTimeout(r, 75_000));
      assert.equal(dropped, "", `socket dropped: ${dropped}`);
      assert.ok(socket.connected, "socket not connected after 75 s idle");
    } finally {
      socket.close();
    }
  } finally {
    await proxy.stop();
    for (const t of tables) await t.stop();
    await unlinkWorld(1, "spike-a");
    await unlinkWorld(2, "spike-b");
  }
});
