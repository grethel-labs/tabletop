// node dist/ctl.js status|unload-all (design I1, C2) against the built portal, run as OpsTend's
// one-off container runs it: from "/", with only TABLETOP_DATA_DIR set.
import { before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { alive, build, ctl, fixture, freePort, healthy, loadTable1, run, SECRETS, until } from "./fixtures/portal.ts";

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
    r.child.kill("SIGKILL");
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
    r.child.kill("SIGKILL");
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
    r.child.kill("SIGKILL");
  }
});
