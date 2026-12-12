# Spike notes

What Foundry 14.371 (Node.js build) did when we tried it. Raw observations; the summary for
the portal goes to `docs/spike-findings.md` in Task 6.

## Where the spike runs

- Foundry 14 refuses to start on Node 22: "Foundry Virtual Tabletop requires Node.js version
  24 or greater". `package.json` declares `>=24.22.3 <25.0.0 || >=26.13.1 <27.0.0`.
- The spike runs in a disposable unprivileged Debian 13 LXC (VMID 9601, `tabletop-spike`)
  on cn-0001, on the isolated lab bridge `vmbr9400` (10.94.0.60, NAT out, private ranges
  dropped). Node 24.24.0 from nodejs.org, checked against `SHASUMS256.txt`.
- Release zip `FoundryVTT-Node-14.371.zip`, 154,257,772 bytes,
  sha256 `023aa83d3dc00af9db1de20653d1317f637fdb80cf33ef0f8885b40cf379c1e7`.

## Task 1: one table on a route prefix

- `routePrefix: "play/1"` in `Config/options.json` works. `/play/1/` redirects to
  `/play/1`, which redirects to `/play/1/license` while no license is signed.
- `hostname` does not choose the listening address. With a TCP port Foundry listens on
  `*:<port>` (code: `server.listen(port)` or `0.0.0.0`/`::` by `protocol`). There is no
  option to bind to loopback only.
- `unixSocket: "<path>"` in `options.json` makes Foundry listen on that Unix socket and on
  no TCP port at all (checked with `ss -ltnp`). The flag `--unixSocket=` on the command line
  is ignored; only the options file works. The socket is created `srwxr-xr-x`, so only its
  owner can connect.
- A Unix socket also switches Express to proxy mode (`isProxy`), and it is one of the two
  conditions for `externalAdminAuth` (the other is TLS). Worth a look for the admin path.
- `GET /play/<n>/api/status` answers `{"active":false,"version":"14.371"}` without a
  session. `/api/status` without the prefix is 404.
- `--port` and `--noupnp` are accepted. With `unixSocket` set, `port` is not needed.
- On SIGTERM Foundry calls `process.exit(0)` (also for SIGINT and SIGHUP) and runs its
  shutdown in the `exit` handler. The shutdown log lines and the socket removal are
  usually lost that way: the socket stays behind. `stop()` removes it. Live changes survive
  SIGTERM (Task 5); the `QuitView` route is a candidate for
  a graceful stop.
- A second process on the same data path fails with "Foundry VTT cannot start in this
  directory which is already locked by another process". After a SIGTERM exit the lock is
  released; a new start works at once.

## Task 1: license and EULA

- Entering the key (`POST /play/1/license` with `licenseKey`) writes `Config/license.json`
  with `host`, `license`, `version`, `time`. The server then still needs a signature.
- The EULA dialog loads `/play/<n>/license.html`, which Foundry sends with Express
  `sendFile(<install root>/license.html)`. With the install under `.local/` that answered
  404, because Express refuses paths with a dot segment, and the dialog stayed blank.
  The install must not live under a dot folder: the spike now uses `/srv/foundry/14.371`
  (`FOUNDRY_DIR`), and test 1 checks `license.html` answers 200.
- Agreeing posts to `/play/<n>/license` again (anything without `decline`); the server then
  calls the license server (`LICENSE_SIGNATURE_URL`, needs egress) and adds `signature` to
  `license.json`. Log: "License signature successfully created", then "Software license
  verification succeeded". `decline` clears the key and quits the process.
- Files in `Config/` afterwards: `license.json` (835 bytes, keys `host`, `license`,
  `version`, `time`, `signature`), `options.json`, and a directory `options.json.lock`.
- Copying `license.json` to `.local/tables/2/Config/` lets table 2 start without the
  license page on the same machine: `/play/2` redirects to `/play/2/setup`, log
  "Software license verification succeeded". Whether it holds on another machine is open:
  `host` is Foundry's service id.
- After signing, `GET /play/<n>/license` redirects to `/` and ignores the route prefix.
  Harmless, but the portal should not send people there.
- The portal can do this without a person typing the key: post the key from the secret,
  then post the agreement once the emergency admin has accepted the EULA in the portal.

## Task 2: a world from files

- dnd5e `release-6.1.2` (`system.json`: compatibility minimum `14.367`, verified `14`),
  `dnd5e-release-6.1.2.zip`, 109,027,068 bytes, sha256
  `fd92fd8a4a74faf8ced20e0e419be056d8f73c96463a242c2db7ad1257ce8348` (matches GitHub's
  asset digest). Unpacked once to `.local/shared/systems/dnd5e`, symlinked into each
  table's `Data/systems/dnd5e`; Foundry serves its files through the link
  (`/play/1/systems/dnd5e/system.json` 200).
- A world folder symlinked into `Data/worlds/<id>` is found and launched with
  `--world=<id>`. No copy needed.
- Minimal `world.json` Foundry 14.371 accepts: `id`, `title`, `system`, `systemVersion`,
  `coreVersion`, `compatibility`. Without `coreVersion` it logs "Metadata validation failed
  ... coreVersion: may not be undefined", then "The requested World ... is not available
  to auto-launch", and **still starts** without a world. The portal must check
  `api/status` `active` after a start, not only that the socket answers.
- On launch Foundry adds `lastPlayed` and `flags` to `world.json` and creates LevelDB
  folders under `data/`: actors, cards, combats, effects, fog, folders, items, journal,
  macros, messages, playlists, scenes, settings, tables, users (each with `CURRENT`,
  `LOCK`, `LOG`, `MANIFEST-*`, `*.ldb`, `*.log`).
- `api/status` with a world: `{"active":true,"version":"14.371","world":"spike-a",
  "system":"dnd5e","systemVersion":"6.1.2","users":0,"uptime":538}`. `users` is the count
  the portal needs for "table in use" (checked live in Task 5).
- With a world loaded, SIGTERM did log "Shutting down" and "Shutdown success" once; the
  shutdown is still `process.exit(0)` first (see Task 1). After that exit the world's
  LevelDB opens cleanly (Task 3 writes users right after a stop), and changes made
  during play survive the SIGTERM stop (Task 5: a user created and blocked live was in
  the database afterwards).
- Test files run one at a time (`--test-concurrency=1`): two files starting table 1 at
  once hit Foundry's data path lock.

## Egress hosts seen so far

- `foundryvtt.com` — license signing (`/_api/license/sign/`), update check
  (`/_api/license/check/`), release download URL (`/_api/license/download/`), package
  auth (`/_api/packages/auth`).
- `r2.foundryvtt.com` — the release zip (signed, 5-minute URL).
- `ip.foundryvtt.com` — Foundry's public IP discovery (there is a `noIPDiscovery` option;
  to try in the portal).
- `github.com` then `release-assets.githubusercontent.com` — dnd5e and other packages
  installed from GitHub release manifests.
- `nodejs.org` — only for building the image (Node 24), not at run time.

## Task 3: users written into a stopped world

- No probe user was needed: on first launch Foundry creates a user `Gamemaster` (role 4)
  itself, and the code shows the scheme. Key `!users!<16-char id>`, value JSON with
  `_id`, `name`, `role`, `password`, `passwordSalt`, `avatar`, `character`, `color`,
  `pronouns`, `hotbar`, `permissions`, `flags`, `_stats`.
- Password: `pbkdf2(password, salt, 1000, 64, "sha512")` as hex (128 chars); `salt` is a
  64-character hex string stored as `passwordSalt` and used as text. Written by the spike
  with Node's `crypto`, accepted by Foundry.
- Ids must be 16 alphanumeric characters; the spike derives a stable id from the name
  (`userId(name)`), so the portal can do the same from the directory `uid`.
- Role 0 blocks: Foundry's `canJoin` refuses before it looks at the password ("banned").
  A member rewritten to role 0 while the world was stopped could not join with the
  password they had used before.
- Join: `POST /play/<n>/join`, form or JSON body `action=join&userId=<id>&password=<pw>`.
  Success: `200 {"request":"join","status":"success","message":"JOIN.LoginSuccess",
  "redirect":"/play/1/game"}`. A wrong password is refused.
- Foundry refuses every POST with `400 {"error":"The request could not be processed."}`
  unless `Sec-Fetch-Site: same-origin` or `Origin` equals `<protocol>://<host>` of the
  request. The server-side join sends `Origin: http://localhost` with `Host: localhost`.
  The proxy must keep the browser's Host and Origin consistent (Task 4).
- A join sets `session` twice (a fresh session, then the rotated id); the last one is the
  valid one. Cookies: `session` (Max-Age 1 day, `Path=/`, HttpOnly, SameSite=Strict,
  `Secure` only with TLS or `proxySSL`) and `device-<userId>` (30 days, HMAC over the
  user's password hash). `GET /play/1/game` with that session answers 200; without it,
  a redirect to `/play/1/join`.
- Failed logins are limited: 10 failures within 5 minutes per user and device, then
  `429` with `Retry-After`.

## Task 4: one origin, two tables

- Through a plain proxy (cookies untouched), joining table 2 overwrote table 1's
  `session` cookie (`Path=/`), and `/play/1/game` redirected to `/play/1/join`. Rewriting
  every `Set-Cookie` path to `/play/<n>/` (`http-proxy-3` `cookiePathRewrite`) fixed it:
  one cookie jar kept a session on both tables.
- The proxy reaches each table over its Unix socket (`target: { socketPath }`), for HTTP
  and the WebSocket upgrade. Host and Origin pass through unchanged, so Foundry's
  same-origin checks see `http://127.0.0.1:8080` on both sides. Behind TLS the proxy must
  forward `X-Forwarded-Proto: https` (Foundry trusts it in socket mode) or Foundry will
  compute an `http://` origin and refuse POSTs and sockets; to verify in the portal.
- Socket.IO: path `/play/<n>/socket.io`, WebSocket only, session from the `cookie` header,
  same Origin check as POSTs. Server `pingInterval` 20 s, `pingTimeout` 600 s. A socket
  through the proxy stayed connected 75 s idle (proxy without idle timeout).
- Real browser (Chromium in the Claude app, tunnel to the LXC): joined table 1 and table 2
  as `alice` in two tabs; after about 2 minutes both were still connected and reloading
  either game page kept the user signed in. `api/status` showed `users: 1` on each.
- The join page lists every user of the world, also blocked ones, to anyone who can reach
  it. The portal should not let people reach `/join`; it joins server-side and sends them
  straight to `/game`.
- The join page offers "Return to Setup" with the administrator password. With no admin
  password set, setup is open to anyone who reaches the table. The portal must set
  `adminPassword` (from a generated secret) and block `/play/<n>/setup` and `/auth` at the
  proxy for players.
- Both tables ran at the same time on one license only for these local tests.

## Task 5: live count and live users

- `api/status` `users` counts connected sockets. A Socket.IO client signed in as a player
  raised it to 1 at once (first poll, under 250 ms); closing it brought it back to 0 at
  once. No delay to wait for.
- A Socket.IO client can reach a table over its Unix socket with an `http.Agent` whose
  `createConnection` opens the socket; the session goes in the `cookie` header and an
  `Origin: http://localhost` header is needed, as for POSTs.
- Document changes go over the socket as `emit("modifyDocument", {type, action,
  operation}, ack)`, the same call the Foundry client makes (`client/data/
  client-backend.mjs`, `#buildRequest`). The server takes the acting user from the
  socket's session; only a Gamemaster may create users.
  - Create: `{type: "User", action: "create", operation: {data: [{_id, name, role,
    password}], keepId: true, modifiedTime, render: true}}`. The password goes in plain
    text and Foundry hashes it (pbkdf2 as in Task 3). The ack's `result[0]._id` is the id.
  - Update: `{type: "User", action: "update", operation: {updates: [{_id, role: 0}],
    diff: true, modifiedTime, render: true}}`.
- A user created live could join at once with the password; after the live role change to
  0 the same password was refused. No restart.
- After stopping the table with SIGTERM, the live-created user was in the world's users
  database with role 0: live writes reach disk before Foundry exits.
- So the portal can add a member to a running campaign or block one without a restart,
  if it holds a Gamemaster session on that table. For a stopped campaign it writes the
  database directly (Task 3).

## After the final review

- `api/status` `users`: a Socket.IO client with no valid session connects but is not
  counted; a Gamemaster socket is counted (1 with only the GM, 2 with GM and a player).
- Live role change to 0: the blocked user's open socket was disconnected by the server
  ("io server disconnect") within the 5 s wait; their old session cookie then answered
  `/play/1/game` with `302 /play/1/join`.
- After a Foundry restart an old session cookie leads to `/join`: sessions are in memory.
- Handoff: `GET /handoff/<n>/<name>` on the spike proxy joins server-side and answers
  `302 /play/<n>/game` with `Set-Cookie: session=<id>; Path=/play/<n>/; HttpOnly;
  SameSite=Strict`. Works in `04-proxy.test.ts` and in Chromium for tables 1 and 2 in
  one browser.
- `externalAdminAuth` (code): off by default; with it the admin identity comes from the
  `x-admin-user` / `x-admin-secret` headers, it needs `adminUsername`, `adminPassword` and
  a socket or TLS, and `session` becomes `SameSite=Lax`. Without an admin password
  `authenticateAdmin` returns success for every request. Not tried.
