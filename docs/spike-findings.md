# Foundry spike findings

What we assumed about Foundry, what Foundry 14.371 (Node.js build) did, and how we know.
The spike is in `spike/`; raw notes are in `spike/NOTES.md`. Plan:
`docs/superpowers/plans/2026-12-12-foundry-spike.md`.

**Where it ran.** A disposable unprivileged Debian 13 LXC on cn-0001 (VMID 9601,
`tabletop-spike`, lab bridge `vmbr9400`), Node.js 24.24.0, dnd5e `release-6.1.2`. The owner
entered the license key and accepted the EULA in Foundry's own page.

**Evidence.** `cd /srv/tabletop/spike && npm test` (five test files, run one at a time)
passed twice in a row on 12 December 2026, and again after the review fixes. A check in a real browser
(Chromium in the Claude app, through an SSH tunnel) is described under 4.

No verdict is "does not work". Four need a change against the design; they are marked.

## 1. A table runs under a route prefix, reachable only through the portal

- **Assumed:** Foundry listens on `127.0.0.1:3000<n>` with route prefix `play/<n>`.
- **Observed:** The route prefix works. Foundry cannot bind TCP to loopback: with a port it
  listens on `*:<port>`, whatever `hostname` says. With `unixSocket` in `options.json` it
  listens on that socket only and opens no TCP port (`ss -ltnp`). The command line flag
  `--unixSocket` is ignored.
- **Verdict:** works with a change. Tables listen on a Unix socket; the portal proxies to
  it. Test: `01-start.test.ts`.

## 2. Foundry must not live under a dot folder

- **Assumed:** any install path works.
- **Observed:** with the install under `.local/`, the EULA dialog stayed blank:
  `/play/1/license.html` answered 404, because Express `sendFile` refuses paths with a dot
  segment. After moving the install to `/srv/foundry/14.371` it answered 200.
- **Verdict:** works with a change. Keep the release, and to be safe the data, out of dot
  folders. Test: `01-start.test.ts` (license.html check, failed under `.local`, passes now).

## 3. License and EULA

- **Assumed:** the key is entered once per table; a second table needs it too.
- **Observed:** entering the key writes `Config/license.json`; accepting the EULA posts
  again and Foundry fetches a signature from `foundryvtt.com` (log: "License signature
  successfully created", then "Software license verification succeeded"). To learn how
  the file behaves, a copied, signed `license.json` was tried on a second table on the
  same machine: it started without the license page. This was a local test only; running
  two tables on one key is the spec's anti-goal, and the portal gives each table its own
  key. Whether a copy holds on another machine is not known (the file carries a host id).
- **Verdict:** works. The portal can enter the key from the secret; the emergency admin
  accepts the EULA in the portal.

## 4. Two tables on one origin keep separate sessions

- **Assumed:** cookies collide unless the proxy rewrites their path.
- **Observed:** confirmed. Without the rewrite, joining table 2 overwrote table 1's
  `session` cookie (`Path=/`) and table 1 sent the player back to `/join`. With every
  `Set-Cookie` path rewritten to `/play/<n>/`, one cookie jar kept both sessions, and an
  idle WebSocket through the proxy stayed open 75 s (Foundry pings every 20 s, so this
  rules out short proxy timeouts, not long ones). In a real browser, two tabs signed in
  to both tables stayed connected and signed in for about 2 minutes, across reloads.
- **Handoff:** the portal's way in was tried too: a route joins server-side and answers
  `302 /play/<n>/game` with the session cookie on `Path=/play/<n>/`. In `04-proxy.test.ts`
  and in Chromium this opened the game as the user, for both tables in one browser, and
  table 1 stayed signed in after the handoff to table 2.
- **Verdict:** works with the planned rewrite. Test: `04-proxy.test.ts` (failed without
  the rewrite, passes with it).

## 5. Worlds and systems from files

- **Assumed:** a world folder and a shared system can be linked into a table.
- **Observed:** a symlinked world in `Data/worlds/<id>` and a symlinked system in
  `Data/systems/dnd5e` work; `--world=<id>` launches the world. Foundry 14.371 needs
  `coreVersion` in `world.json`. A world that fails validation does not stop the server: it
  starts without a world.
- **Verdict:** works. The portal must check `api/status` `active` after a start. Test:
  `02-world.test.ts`.

## 6. Users written into a stopped world, and the server-side join

- **Assumed:** the portal can write users with a password it sets, and join for the
  player.
- **Observed:** users are JSON documents in the world's `data/users` LevelDB; the password
  is `pbkdf2(password, salt, 1000, 64, "sha512")` in hex. Users written this way joined;
  a wrong password and role 0 were refused, also for a member blocked after joining
  before. Foundry refuses every POST without a matching `Origin` (or `Sec-Fetch-Site:
  same-origin`). A join sets `session` twice; the last one opens `/game`.
- **Verdict:** works with a change: the server-side join sends `Origin`. Test:
  `03-users.test.ts`.

## 7. Players counted, users changed live

- **Assumed:** `api/status` shows connected players; users can be created live over the
  Gamemaster's socket.
- **Observed:** `users` in `api/status` counts signed-in users with an open socket: a
  player's socket raised it to 1 and a clean close brought it back to 0 at once; a socket
  without a valid session was not counted; the portal's Gamemaster socket was counted.
  An unclean drop was not tried (Foundry's `pingTimeout` is 600 s). A Gamemaster socket
  created a user (`modifyDocument`, plain password, Foundry hashes it), who could join at
  once. A live role change to 0 disconnected that user's open socket ("io server
  disconnect"), made their old session redirect to `/join`, and refused a new join. Both
  changes were in the database after a SIGTERM stop.
- **Blocking a stopped world:** sessions live in Foundry's memory, so a restart ends every
  old session (seen in the browser: an old cookie went to `/join` after a restart). A
  member blocked while the world was stopped cannot use an old session either.
- **Verdict:** works. The portal opens its Gamemaster socket only for a change, with a
  dedicated portal user, or the table looks in use. Test: `05-live.test.ts`.

## 8. Stopping a table

- **Evidence:** `stop()` in every test; Foundry's handler read in `dist/init.mjs`; test 5
  reads the database after the stop.
- **Observed:** SIGTERM, SIGINT and SIGHUP make Foundry call `process.exit(0)`; it
  shuts down in the `exit` handler. Its log lines and the socket removal are often lost;
  live changes were still on disk. The data path is locked while a process runs; after
  the exit the lock is free.
- **Verdict:** works with a change: the portal removes the socket after the process ends.

## Also found

- **Node.js 24 or 26 is required** (`>=24.22.3 <25 || >=26.13.1 <27`); Foundry refuses
  Node 22.
- **The join page lists every user**, also blocked ones, to anyone who reaches it. The
  portal joins server-side and should not send people to `/join`.
- **Setup is open without an admin password.** "Return to Setup" on the join page takes
  the administrator password; with none set, Foundry treats every request as admin. The
  portal must set one and block `/play/<n>/setup` and `/auth` for players. An alternative
  for the portal itself, `externalAdminAuth`, is listed as open in the contract.
- **Failed logins** are limited to 10 per 5 minutes per user and device (then 429).
- After signing, `/play/<n>/license` redirects to `/` and ignores the prefix.
