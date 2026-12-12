# Foundry Spike Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prove or refute, with the owner's Foundry license on this Mac, the six Foundry behaviours the tabletop portal depends on, and write down the exact interface the portal will use.

**Architecture:** Throwaway TypeScript scripts in `spike/` drive a real Foundry release (Node.js build) from `.local/` on loopback ports: two Foundry processes as two tables, a small reverse proxy in front of them, LevelDB writes to a stopped world, a server-side join, the status endpoint, and a Socket.IO client acting as a Gamemaster. Each behaviour is one `node:test` file that passes only if Foundry behaves as the design assumes. The result is two documents that the main plan is written from.

**Tech Stack:** Node.js 22 (installed: v22.23.2), TypeScript run with `tsx`, `node:test`, `classic-level`, `http-proxy-3`, `socket.io-client` (version matched to the one Foundry ships).

**Spec:** `docs/superpowers/specs/2026-12-12-tabletop-design.md` (section "Spike first"; also "Calls made after the builder check": live user creation, egress hosts).

**Scope:** This is plan 1 of 4. Plan 2 (the tabletop portal, image, adapter, VM/LXC) is written from this spike's results. Plans 3 and 4 change `grethel-labs/directory` and `grethel-labs/identity` and do not depend on this spike.

## Global Constraints

- Nothing from Foundry is committed: the release, data paths, worlds, licenses and logs live under `.local/`, which is git-ignored.
- The owner downloads the Foundry release and types the license key and accepts the EULA in Foundry's own page. The agent never types the license key, the Foundry account password or accepts terms.
- Foundry build: `14.371` (Node.js release). dnd5e: the newest `release-*` tag on `foundryvtt/dnd5e` whose `system.json` lists compatibility with `14`; pin the exact tag in `spike/versions.json`.
- Foundry processes bind to `127.0.0.1` only: table 1 on port 30001 with route prefix `play/1`, table 2 on 30002 with `play/2`. The proxy listens on `127.0.0.1:8080`.
- Spike code is not product code: no lint gate, minimal tests, but every finding states what was run.

## Review Focus

1. Two tables in one browser: logging into table 2 must not log the person out of table 1 (cookie paths). Pinned by Task 4's two-jar test.
2. A user written into a stopped world must be able to join with the password the portal set; a wrong password must be refused. Pinned by Task 3.
3. A blocked (removed) member must not be able to join even if they knew an old password. Pinned by Task 3.
4. The status endpoint must count a connected player and drop to zero after disconnect, within a bounded time. Pinned by Task 5.
5. WebSocket traffic through the proxy must survive longer than 60 s idle. Pinned by Task 4.

---

### Task 1: Spike workspace and one running table

**Files:**
- Create: `.gitignore` (`.local/`, `node_modules/`, `*.log`)
- Create: `spike/package.json`, `spike/tsconfig.json`, `spike/versions.json`
- Create: `spike/lib/foundry.ts`
- Create: `spike/README.md` (what the owner does by hand, in order)
- Test: `spike/test/01-start.test.ts`

**Interfaces:**
- Produces: `startTable(n: 1 | 2, opts: { world?: string }): Promise<TableProcess>`; `TableProcess = { n, port, prefix, stop(): Promise<void>, log(): string }`; `FOUNDRY_DIR = ".local/foundry/14.371"`; `dataPath(n) = ".local/tables/<n>"`; `worldsDir = ".local/campaigns"`.

- [ ] **Step 1: Owner action — get Foundry.** Ask the owner to download the Linux/Node.js build `14.371` from their account and unpack it to `.local/foundry/14.371/` (the folder that contains `main.js`). Ask for permission before any download the agent itself makes (dnd5e in Task 2).
- [ ] **Step 2: Write the failing test** `01-start.test.ts`: starts table 1 without a world, asserts `GET http://127.0.0.1:30001/play/1/` answers 200 or a redirect to `/play/1/license` or `/play/1/setup`, and that nothing listens on `0.0.0.0:30001` (bind check with `lsof -iTCP:30001 -sTCP:LISTEN -n -P` shows `127.0.0.1`).
- [ ] **Step 3: Run it.** `cd spike && npx tsx --test test/01-start.test.ts` → FAIL (`startTable` missing).
- [ ] **Step 4: Implement `startTable`.** Writes `.local/tables/<n>/Config/options.json` with `port`, `routePrefix: "play/<n>"`, `upnp: false`, `hostname: "127.0.0.1"`, `updateChannel: "stable"`, then spawns `node <FOUNDRY_DIR>/main.js --dataPath=<abs> --port=<port> --noupnp` (plus `--world=<id>` when given), resolves when the log shows the server listening. Record which of these flags Foundry accepted (log lines) in `spike/NOTES.md`.
- [ ] **Step 5: Run it.** Expected: PASS.
- [ ] **Step 6: Owner action — license and EULA.** The owner opens `http://127.0.0.1:30001/play/1/`, enters the license key and accepts the EULA. Record in `NOTES.md` which files this created in `.local/tables/1/Config/` (expected `license.json`) and whether copying that file to `.local/tables/2/Config/` lets table 2 start without the license page.
- [ ] **Step 7: Commit** `.gitignore spike/` — `spike: start a Foundry table on a route prefix`.

### Task 2: A world created from files, launched at start

**Files:**
- Create: `spike/lib/world.ts`
- Test: `spike/test/02-world.test.ts`

**Interfaces:**
- Consumes: `startTable`, `worldsDir`.
- Produces: `installSystem(tag: string): Promise<void>` (into `.local/shared/systems/dnd5e`, linked into each table's `Data/systems`); `createWorld(id: string, title: string): Promise<string>` (folder `.local/campaigns/<id>/world` with `world.json`); `linkWorld(n, id)` / `unlinkWorld(n, id)`.

- [ ] **Step 1: Ask permission, then download dnd5e** at the tag in `versions.json` from its GitHub release (state file name, source and size when asking). Record the hosts the download redirected through in `NOTES.md` (egress list).
- [ ] **Step 2: Write the failing test**: `createWorld("spike-a","Spike A")`, `linkWorld(1,"spike-a")`, `startTable(1,{world:"spike-a"})`; assert `GET /play/1/join` answers 200 (a launched world shows the join page) and the log names world `spike-a`.
- [ ] **Step 3: Run it** → FAIL.
- [ ] **Step 4: Implement** `installSystem`, `createWorld` (minimal `world.json`: `id`, `title`, `system: "dnd5e"`, `compatibility.minimum/verified` from the Foundry build, `systemVersion` from the pinned tag), `linkWorld` (symlink `.local/tables/<n>/Data/worlds/<id>` → campaign world folder). If Foundry refuses a symlinked world, try a bind-free alternative (move the folder in and back) and record which works.
- [ ] **Step 5: Run it** → PASS. Record which database folders Foundry created under the world's `data/`.
- [ ] **Step 6: Commit** — `spike: create and launch a world from files`.

### Task 3: Users written into a stopped world

**Files:**
- Create: `spike/lib/users.ts`
- Test: `spike/test/03-users.test.ts`

**Interfaces:**
- Consumes: `createWorld`, `linkWorld`, `startTable`.
- Produces: `writeUsers(worldDir: string, users: SpikeUser[]): Promise<void>`; `SpikeUser = { id: string; name: string; role: 1 | 4; password: string | null }` (`null` = blocked); `join(n, userId, password): Promise<{ ok: boolean; cookie?: string; status: number }>`.

- [ ] **Step 1: Inspect** a user Foundry itself created (owner creates one user `probe` in table 1's world through the Gamemaster's User Management, with a password): stop the table, dump `data/users` with `classic-level`, and record in `NOTES.md` the key format, the fields, and how the password is stored (plain, hash, salt fields).
- [ ] **Step 2: Write the failing test**: with the table stopped, `writeUsers` with `alice` (role 4, password `pw-a`), `bob` (role 1, `pw-b`), `carol` (role 1, `null`); start the world; assert `join(1,"alice","pw-a").ok`, `join(1,"bob","pw-b").ok`, `!join(1,"bob","wrong").ok`, `!join(1,"carol","").ok`, `!join(1,"carol","pw-c").ok`.
- [ ] **Step 3: Run it** → FAIL.
- [ ] **Step 4: Implement** `writeUsers` in the format found in Step 1 (hash the password the way Foundry does if it hashes; a blocked user gets role 0 and a random unknown password); `join` posts Foundry's join form to `/play/<n>/join` the way the browser does (capture the request in the browser's network tab once, record it) and returns the `Set-Cookie` session.
- [ ] **Step 5: Run it** → PASS, or record exactly what Foundry rejected.
- [ ] **Step 6: Commit** — `spike: write world users while the world is stopped`.

### Task 4: Proxy with separated cookies and WebSockets

**Files:**
- Create: `spike/proxy.ts`
- Test: `spike/test/04-proxy.test.ts`

**Interfaces:**
- Consumes: `startTable`, `writeUsers`, `join`.
- Produces: `startProxy(): Promise<{ stop(): Promise<void> }>` on `127.0.0.1:8080`, routing `/play/<n>/` to table n, rewriting every `Set-Cookie` `Path` to `/play/<n>/`, proxying WebSocket upgrades.

- [ ] **Step 1: Write the failing test**: both tables running with a world each and user `alice`; through the proxy, with one cookie jar: join table 1, join table 2, then `GET /play/1/game` and `GET /play/2/game` both answer the game page (not a redirect to `/join`). Then open a Socket.IO connection to table 1 through the proxy with the jar's cookie, stay idle 75 s, assert it is still connected.
- [ ] **Step 2: Run it** → FAIL.
- [ ] **Step 3: Implement `startProxy`** with `http-proxy-3`; no timeout on upgraded sockets.
- [ ] **Step 4: Run it** → PASS. Owner check in a real browser: sign into both tables in two tabs of one browser, play-click around 2 minutes, both stay signed in. Record the result.
- [ ] **Step 5: Commit** — `spike: separate table sessions behind one origin`.

### Task 5: Connected users and live user creation

**Files:**
- Create: `spike/lib/live.ts`
- Test: `spike/test/05-live.test.ts`

**Interfaces:**
- Consumes: everything above.
- Produces: `connectedUsers(n): Promise<number>`; `connectAs(n, cookie): Promise<Socket>`; `createUserLive(n, gmCookie, user: SpikeUser): Promise<string>` (returns the new user id).

- [ ] **Step 1: Write the failing test**: with no browser connected, `connectedUsers(1) === 0`; after `connectAs(1, bobCookie)` it is `1` within 5 s; after disconnecting, `0` within 30 s (record the actual delay). Then `createUserLive(1, aliceCookie, {id:"dave", name:"Dave", role:1, password:"pw-d"})` and `join(1,"dave","pw-d").ok` without restarting the table; then set dave's role to 0 live and assert he can no longer join.
- [ ] **Step 2: Run it** → FAIL.
- [ ] **Step 3: Implement** `connectedUsers` from Foundry's status endpoint (try `/play/<n>/api/status`; record its JSON); `createUserLive` by emitting Foundry's document-modification event over the Gamemaster's socket (find its name and payload by watching the socket frames while the owner creates a user in the UI; record them).
- [ ] **Step 4: Run it** → PASS, or record exactly which part does not work.
- [ ] **Step 5: Commit** — `spike: count connected users and create users live`.

### Task 6: Findings and the portal's Foundry contract

**Files:**
- Create: `docs/spike-findings.md` (per behaviour: assumed, observed, verdict works/works-with-change/does-not-work, evidence: command and output)
- Create: `docs/foundry-contract.md` (exactly what plan 2 relies on: start command and flags, `options.json` fields, data folder layout, world folder minimum, users DB format and password scheme, join request, cookie names and paths, status endpoint JSON, socket event for user changes, egress hosts for the release and for systems/modules, Node.js version Foundry requires)
- Modify: `docs/superpowers/specs/2026-12-12-tabletop-design.md` only if a verdict is "does-not-work" (mark the affected section and the owner decision needed)

- [ ] **Step 1: Run all spike tests once more**: `cd spike && npx tsx --test test/` → all PASS or failures explained in findings.
- [ ] **Step 2: Write both documents** from `spike/NOTES.md` and the test runs.
- [ ] **Step 3: Owner review** of any "does-not-work" verdict before plan 2 is written.
- [ ] **Step 4: Commit** — `docs: record the Foundry spike and the portal's Foundry contract`.
