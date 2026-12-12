# The portal's Foundry contract

Exactly what the tabletop portal relies on from Foundry VTT 14.371 (Node.js build). Each
point was seen in the spike (`docs/spike-findings.md`). If Foundry is upgraded, check
these again before the new build is allowed.

## Runtime

- Node.js `>=24.22.3 <25` or `>=26.13.1 <27`. The spike used 24.24.0.
- Release: `FoundryVTT-Node-<build>.zip`, unpacked so `main.js` is at the top. Never under
  a path with a dot segment (Express `sendFile` refuses it; the EULA dialog breaks).
- dnd5e: `release-6.1.2` (`compatibility.minimum` `14.367`, `verified` `14`).

## One table

- Start: `node <release>/main.js --dataPath=<table dir> --noupnp [--world=<id>]`.
- `<table dir>/Config/options.json`:
  `{"unixSocket": "<table dir>/foundry.sock", "routePrefix": "play/<n>", "upnp": false,
  "updateChannel": "stable"}`. The portal also sets an admin password (see Setup).
  `unixSocket` must be in this file; the command line flag is ignored.
- Foundry then listens on the socket only, mode `srwxr-xr-x`, and opens no TCP port.
- Ready: `GET /play/<n>/api/status` over the socket answers. A world is loaded only if
  `active` is `true` and `world` is the expected id; a broken world still starts the
  server without one.
- Stop: SIGTERM, then remove the socket file after the process exits. Wait up to 15 s,
  then SIGKILL. Live changes are on disk after a SIGTERM exit.
- One process per data path: a second start fails with "already locked by another
  process".

## Folders

```
<table dir>/Config/options.json        written by the portal
<table dir>/Config/license.json        written by Foundry (key, then signature)
<table dir>/Data/systems/dnd5e  ->     shared system folder (symlink)
<table dir>/Data/worlds/<id>    ->     campaign world folder (symlink)
<table dir>/foundry.sock               while running
```

## World

- Minimum `world.json`: `id`, `title`, `system: "dnd5e"`, `systemVersion`, `coreVersion:
  "14.371"`, `compatibility: {minimum: "14", verified: "14.371"}`. Foundry adds
  `lastPlayed` and `flags`.
- On first launch Foundry creates `data/<collection>` LevelDB folders (actors, cards,
  combats, effects, fog, folders, items, journal, macros, messages, playlists, scenes,
  settings, tables, users). If `users` is empty it creates a user `Gamemaster` (role 4).

## Users

- Stored in `data/users` (LevelDB, `classic-level` 3) under `!users!<id>`, value JSON:
  `_id`, `name`, `role`, `password`, `passwordSalt`, `avatar`, `character`, `color`,
  `pronouns`, `hotbar`, `permissions`, `flags`, `_stats`.
- `_id`: 16 characters `[A-Za-z0-9]`; the portal derives it from the person's `uid`.
- `passwordSalt`: 64 hex characters, used as text. `password`:
  `pbkdf2(password, passwordSalt, 1000, 64, "sha512")` as hex.
- Roles: 4 Gamemaster, 1 Player, 0 no access (refused before the password is checked).
- Write only while the world is stopped. While it runs, use the socket (below).

## Join (server-side)

- `POST /play/<n>/join`, `content-type: application/x-www-form-urlencoded` (JSON works
  too), body `action=join&userId=<id>&password=<pw>`.
- Required header: `Origin` equal to `<protocol>://<Host>` of the request (or
  `Sec-Fetch-Site: same-origin`); otherwise `400 {"error":"The request could not be
  processed."}`.
- Success: `200 {"request":"join","status":"success","message":"JOIN.LoginSuccess",
  "redirect":"/play/<n>/game"}`. Failure: 401; after 10 failures in 5 minutes per user and
  device, 429 with `Retry-After`.
- Cookies: `session=<id>` is set twice; the **last** one is valid (Max-Age 86400,
  `Path=/`, HttpOnly, `SameSite=Strict`, `Secure` only with TLS or `proxySSL`). Also
  `device-<userId>` (30 days). The portal hands `session` to the browser on
  `Path=/play/<n>/`.

## Proxy

- `/play/<n>/...` goes to table n's socket, HTTP and WebSocket upgrades.
- Rewrite every `Set-Cookie` path to `/play/<n>/`.
- Keep `Host` and `Origin` as the browser sent them. Behind TLS, forward
  `X-Forwarded-Proto: https` (to verify in the portal; Foundry trusts proxy headers in
  socket mode).
- No idle timeout on upgraded connections. Foundry pings every 20 s.
- Block for players: `/play/<n>/join`, `/play/<n>/setup`, `/play/<n>/auth`,
  `/play/<n>/license`.

## Status

- `GET /play/<n>/api/status`, no session needed:
  `{"active":true,"version":"14.371","world":"<id>","system":"dnd5e",
  "systemVersion":"6.1.2","users":<connected>,"uptime":<s>}`; without a world
  `{"active":false,"version":"14.371"}`.
- `users` is the number of connected players; it changes at once on connect and
  disconnect. "Table in use" means `users > 0`.

## Live user changes

- Socket.IO, path `/play/<n>/socket.io`, WebSocket only, `cookie: session=<id>` of a
  Gamemaster, `Origin` as for POSTs.
- Create: `emit("modifyDocument", {type: "User", action: "create", operation: {data:
  [{_id, name, role, password}], keepId: true, modifiedTime: <ms>, render: true}}, ack)`.
  The password is sent in plain text over the local socket; Foundry hashes it. The ack's
  `result[0]._id` is the new id; errors come as `ack.error`.
- Update (block): `{type: "User", action: "update", operation: {updates: [{_id, role:
  0}], diff: true, modifiedTime: <ms>, render: true}}`.

## License

- `POST /play/<n>/license` with `licenseKey`, then a second POST to accept the EULA
  (anything without `decline`; `decline` clears the key and quits).
- Result: signed `Config/license.json`. A copy starts another table on the same machine.

## Setup

- Set an administrator password from a generated secret, so "Return to Setup" is not
  open. Players never see it. Not tried in the spike: Foundry's code hashes it with
  `passwordSalt` and writes `Config/admin.txt` (`setAdministratorPassword`); plan 2 tests
  how to set it before the first start.

## Egress

- Run time: `foundryvtt.com` (license signing `/_api/license/sign/`, update check,
  package auth), `ip.foundryvtt.com` (IP discovery; try the `noIPDiscovery` option).
- Release download: `foundryvtt.com` (signed URL from `/_api/license/download/` with the
  account), then `r2.foundryvtt.com` (the zip, URL valid 5 minutes).
- Systems and modules from GitHub releases: `github.com`, then
  `release-assets.githubusercontent.com`.
- Image build only: `nodejs.org`.
