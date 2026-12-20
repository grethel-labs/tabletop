// node dist/ctl.js status|unload-all (design I1, C2) against the built portal, run as OpsTend's
// one-off container runs it: from "/", with only TABLETOP_DATA_DIR set.
import { before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, lchownSync, readdirSync, readFileSync, statSync } from "node:fs";
import net from "node:net";
import { resolve } from "node:path";
import { alive, build, ctl, kill, fixture, freePort, healthy, MAIN, run, SECRETS, signInAdmin, loadTable1, until } from "./fixtures/portal.ts";

before(build);

const NOT_RUNNING = '{"format":1,"error":"the portal is not running"}\n';

// A socket file nobody answers on, as a portal killed with SIGKILL leaves it.
async function deadSocket(path: string): Promise<void> {
  const child = spawn(process.execPath, ["-e", `require("node:net").createServer().listen(${JSON.stringify(path)}, () => process.kill(process.pid, "SIGKILL"))`]);
  await new Promise((done) => child.once("exit", done));
  assert.ok(statSync(path).isSocket());
}

test("status prints the tables and the steps in OpsTend's envelope; the socket is 0600 and gone after SIGTERM", { timeout: 60_000 }, async () => {
  const f = await fixture();
  const data = f.env.TABLETOP_DATA_DIR!;
  const sock = resolve(data, "portal/ctl.sock");
  const r = run(f.env, f.root);
  try {
    await healthy(r, f.port);
    assert.equal(statSync(sock).mode & 0o777, 0o600);
    assert.ok(statSync(sock).isSocket());
    let got = await ctl(data, "status");
    await until("the start-up steps done", async () => {
      got = await ctl(data, "status");
      return JSON.parse(got.out).data?.release?.state === "ok" && JSON.parse(got.out).data?.dnd5e?.state === "ok";
    });
    assert.equal(got.code, 0, got.out + got.err);
    assert.equal(got.err, "");
    assert.ok(got.out.endsWith("\n") && got.out.split("\n").length === 2, "not one line");
    const answer = JSON.parse(got.out);
    assert.deepEqual(Object.keys(answer), ["format", "data"]);
    assert.equal(answer.format, 1);
    assert.deepEqual(answer.data, {
      tables: [{ n: 1, campaign: null, state: "free", license: "signed" }],
      release: { version: "14.371", state: "ok" },
      dnd5e: { state: "ok" },
      signIn: [],
    });
    for (const secret of Object.values(SECRETS)) assert.ok(!got.out.includes(secret), "status printed a secret");

    r.child.kill("SIGTERM");
    assert.equal((await r.exited).code, 0, r.err());
    assert.equal(existsSync(sock), false, "ctl.sock was left behind");
    assert.deepEqual(await ctl(data, "status"), { code: 1, out: NOT_RUNNING, err: "" });
  } finally {
    kill(r, f);
  }
});

test("unload-all stops a loaded table and writes an audit line by ctl", { timeout: 60_000 }, async () => {
  const f = await fixture();
  const data = f.env.TABLETOP_DATA_DIR!;
  const r = run(f.env, f.root);
  try {
    await healthy(r, f.port);
    const load = await loadTable1(f);
    assert.equal(load.status, 303, await load.text());
    const [pid] = readdirSync(f.pids).map(Number);
    assert.ok(pid && alive(pid));
    const loaded = JSON.parse((await ctl(data, "status")).out);
    assert.deepEqual(loaded.data.tables, [{ n: 1, campaign: f.campaign, state: "running", license: "signed" }]);

    const got = await ctl(data, "unload-all");
    assert.equal(got.code, 0, got.out + got.err);
    const answer = JSON.parse(got.out);
    assert.equal(answer.format, 1);
    assert.deepEqual(answer.data.tables, [{ n: 1, campaign: null, state: "free", license: "signed" }]);
    assert.equal(alive(pid), false, "the table's Foundry still runs");
    const audit = readFileSync(resolve(data, "portal/audit.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(audit.map((l) => [l.actor, l.action, l.table, l.campaign]), [
      ["admin", "load", 1, f.campaign],
      ["ctl", "unload", 1, f.campaign],
    ]);
    assert.equal(r.child.exitCode, null, "the portal stopped");
    r.child.kill("SIGTERM");
    assert.equal((await r.exited).code, 0, r.err());
  } finally {
    kill(r, f);
  }
});

test("without a running portal ctl prints exactly the not-running error and exits 1, also on a dead socket", { timeout: 30_000 }, async () => {
  const f = await fixture();
  const data = f.env.TABLETOP_DATA_DIR!;
  assert.deepEqual(await ctl(data, "status"), { code: 1, out: NOT_RUNNING, err: "" });
  assert.deepEqual(await ctl(data, "unload-all"), { code: 1, out: NOT_RUNNING, err: "" });
  await deadSocket(resolve(data, "portal/ctl.sock"));
  assert.deepEqual(await ctl(data, "status"), { code: 1, out: NOT_RUNNING, err: "" });
});

test("an unknown or missing command is an error object and exit 1", { timeout: 30_000 }, async () => {
  const f = await fixture();
  const data = f.env.TABLETOP_DATA_DIR!;
  for (const args of [["restart"], [], ["status", "extra"]]) {
    const got = await ctl(data, ...args);
    assert.equal(got.code, 1, `ctl ${args.join(" ")}`);
    assert.equal(got.err, "");
    const answer = JSON.parse(got.out);
    assert.deepEqual(Object.keys(answer), ["format", "error"]);
    assert.equal(answer.format, 1);
    assert.match(answer.error, /status or unload-all/);
  }
});

test("a socket a crash left is replaced at start; a second portal on the same data exits 1 and leaves the first one's socket", { timeout: 60_000 }, async () => {
  const f = await fixture();
  const data = f.env.TABLETOP_DATA_DIR!;
  const sock = resolve(data, "portal/ctl.sock");
  await deadSocket(sock);
  const r = run(f.env, f.root);
  try {
    await healthy(r, f.port);
    assert.equal((await ctl(data, "status")).code, 0);

    const second = run({ ...f.env, TABLETOP_PORT: String(await freePort()) }, f.root);
    const { code } = await second.exited;
    assert.equal(code, 1);
    const lines = second.err().trimEnd().split("\n");
    assert.equal(lines.length, 1, second.err());
    assert.match(lines[0]!, /^tabletop: .*another portal is running on this data dir/);
    assert.equal((await ctl(data, "status")).code, 0, "the first portal's socket was taken away");

    r.child.kill("SIGTERM");
    assert.equal((await r.exited).code, 0, r.err());
  } finally {
    kill(r, f);
  }
});

test("status names a table that is loading and one that is stopping", { timeout: 90_000 }, async () => {
  const f = await fixture({ release: "slow" });
  const data = f.env.TABLETOP_DATA_DIR!;
  const table1 = async (): Promise<{ state: string; campaign: string | null }> => JSON.parse((await ctl(data, "status")).out).data?.tables?.[0];
  const r = run(f.env, f.root);
  try {
    await healthy(r, f.port);
    await until("the start-up steps done", async () => (await table1())?.state === "free");
    const { browser, csrf } = await signInAdmin(`http://127.0.0.1:${f.port}`);
    // The slow Foundry answers 1.5 s after its start.
    const load = browser.post(`/campaigns/${f.campaign}/load`, { csrf, table: "1" });
    await until("table 1 loading", async () => (await table1()).state !== "free");
    assert.deepEqual(await table1(), { n: 1, campaign: null, state: "loading", license: "signed" });
    assert.equal((await load).status, 303);
    assert.deepEqual(await table1(), { n: 1, campaign: f.campaign, state: "running", license: "signed" });
    // It ignores SIGTERM: the unload waits 15 s for SIGKILL.
    const unloading = ctl(data, "unload-all");
    await until("table 1 stopping", async () => (await table1()).state !== "running");
    assert.deepEqual(await table1(), { n: 1, campaign: null, state: "stopping", license: "signed" });
    assert.equal((await unloading).code, 0);
    assert.deepEqual(await table1(), { n: 1, campaign: null, state: "free", license: "signed" });
    r.child.kill("SIGTERM");
    assert.equal((await r.exited).code, 0, r.err());
  } finally {
    kill(r, f);
  }
});

test("a client that keeps its connection open after the answer is dropped within about 1 s", { timeout: 60_000 }, async () => {
  const f = await fixture();
  const sock = resolve(f.env.TABLETOP_DATA_DIR!, "portal/ctl.sock");
  const r = run(f.env, f.root);
  try {
    await healthy(r, f.port);
    // It reads the answer but never closes its side.
    const client = net.connect({ path: sock, allowHalfOpen: true });
    let answer = "";
    client.setEncoding("utf8").on("data", (d: string) => (answer += d));
    const failed = new Promise<NodeJS.ErrnoException>((done) => client.once("error", done));
    client.write('{"command":"status"}\n');
    await until("the answer", () => answer.endsWith("\n"), 5_000);
    assert.match(answer, /^\{"data":/);
    await new Promise((ok) => setTimeout(ok, 1_200));
    // Writing to a connection the portal has closed fails; to one it still holds, it does not.
    client.write("x");
    const error = await Promise.race([failed, new Promise<undefined>((ok) => setTimeout(() => ok(undefined), 1_000))]);
    client.destroy();
    assert.ok(error, "the portal still holds the connection");
    assert.match(error.code ?? "", /^(EPIPE|ECONNRESET)$/);
    r.child.kill("SIGTERM");
    assert.equal((await r.exited).code, 0, r.err());
  } finally {
    kill(r, f);
  }
});

// Under root the portal runs as UID 1000 here, so that the socket's mode applies to it.
test("a control socket the portal may not connect to (EACCES) stops the start and is not removed", { timeout: 60_000 }, async () => {
  const f = await fixture();
  const sock = resolve(f.env.TABLETOP_DATA_DIR!, "portal/ctl.sock");
  const other = net.createServer();
  await new Promise<void>((ok) => other.listen(sock, ok));
  chmodSync(sock, 0o000);
  const asRoot = process.getuid?.() === 0;
  if (asRoot) {
    // The fixture becomes UID 1000's; links (node_modules) are changed, never followed.
    const own = (path: string): void => {
      lchownSync(path, 1000, 1000);
      if (path === sock || statSync(path, { throwIfNoEntry: false }) === undefined) return;
      for (const entry of readdirSync(path, { withFileTypes: true })) {
        const at = resolve(path, entry.name);
        if (entry.isDirectory()) own(at);
        else if (at !== sock) lchownSync(at, 1000, 1000);
      }
    };
    own(f.root);
  }
  let child: ReturnType<typeof spawn> | undefined;
  try {
    child = spawn(process.execPath, [MAIN], { cwd: "/", env: f.env, stdio: ["ignore", "pipe", "pipe"], ...(asRoot ? { uid: 1000, gid: 1000 } : {}) });
    let err = "";
    child.stderr!.setEncoding("utf8").on("data", (d: string) => (err += d));
    child.stdout!.resume();
    const exited = new Promise<number | null>((done) => child!.once("exit", done));
    const code = await Promise.race([exited, new Promise<string>((ok) => setTimeout(() => ok("running"), 10_000))]);
    assert.equal(code, 1, err);
    const lines = err.trimEnd().split("\n");
    assert.equal(lines.length, 1, err);
    assert.ok(lines[0]!.startsWith("tabletop: ") && lines[0]!.includes(sock), lines[0]);
    assert.match(lines[0]!, /EACCES/);
    assert.ok(statSync(sock).isSocket(), "the socket was removed");
  } finally {
    child?.kill("SIGKILL");
    await new Promise((ok) => other.close(ok));
  }
});
