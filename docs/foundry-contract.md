# The portal's Foundry contract

Exactly what the tabletop portal relies on from Foundry VTT 14.371 (Node.js build). Each
point was seen in the spike (`docs/spike-findings.md`). If Foundry is upgraded, check
these again before the new build is allowed.

## Runtime

- Node.js `>=24.22.3 <25` or `>=26.13.1 <27`. The spike used 24.24.0.
- Release: `FoundryVTT-Node-<build>.zip`, unpacked so `main.js` is at the top. Never under
  a path with a dot segment (Express `sendFile` refuses it; the EULA dialog breaks).
  The 14.371 zip holds 12 symlinks, all npm's command links in `node_modules/.bin/`. The
  portal leaves them out and refuses a zip with a link anywhere else.
- dnd5e: `release-6.1.2` (`compatibility.minimum` `14.367`, `verified` `14`).

## One table

- Start: `node <release>/main.js --dataPath=<table dir> --noupnp --noipdiscovery
  [--world=<id>]`. `--noipdiscovery` must be on the command line: `noIPDiscovery` in
  `options.json` is ignored (tried: no effect).
- `<table dir>/Config/options.json`:
  `{"unixSocket": "<table dir>/foundry.sock", "routePrefix": "play/<n>", "upnp": false,
  "updateChannel": "stable", "passwordSalt": "<64 hex>"}`. The portal also sets an admin
  password (see Setup).
  `unixSocket` must be in this file; the command line flag is ignored.
- Foundry then listens on the socket only, mode `srwxr-xr-x`, and opens no TCP port.
- Ready: `GET /play/<n>/api/status` over the socket answers. A world is loaded only if
  `active` is `true` and `world` is the expected id; a broken world still starts the
  server without one.
- Stop: SIGTERM, then remove the socket file after the process exits. Wait up to 15 s,
  then SIGKILL. Live changes are on disk after a SIGTERM exit.
- Foundry sets its signal handlers only after IP discovery, which takes about 1.5-2 s
  after the socket first answers (5 s timeout per query). A SIGTERM after that exits with
  0 and removes the socket. A SIGTERM before that kills the process by the signal (exit
  code null, signal SIGTERM) and leaves the socket. Both are a clean stop. With
  `--noipdiscovery` there is no such window (tried right after the first answer: exit 0).
- One process per data path: a second start fails with "already locked by another
  process". The lock is the directory `Config/options.json.lock`. A stop by signal frees
  it. After a SIGKILL it blocks the next start until it is 10 s old or removed.
- A socket file left behind makes the next start fail with `EADDRINUSE`: remove it first.

## Folders

```
<table dir>/Config/options.json        written by the portal
<table dir>/Config/license.json        written by Foundry (key, then signature)
<table dir>/Data/systems/dnd5e         the table's own writable copy of the shared system
<table dir>/Data/modules/<id>          the table's own writable copy of a shared module
<table dir>/Data/worlds/<id>    ->     campaign world folder (symlink)
<table dir>/foundry.sock               while running
```

Foundry writes to a package's LevelDB compendium packs and locks them while a world runs, so
a system or module folder cannot be read-only or shared by two running tables (tried,
`docs/tried.md`).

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
- `name` must be unique in the world: Foundry refuses a second user with the same name
  ("User names must be unique, but the name ... is already taken."). Tried on create; the
  same check on rename is read from Foundry's code.
- Write only while the world is stopped. While it runs, use the socket (below).
- An admin from a Directory group ([design-admins.md](design-admins.md)) who is not a member
  of the campaign gets a Gamemaster user of their own, its `_id` derived from their `uid`,
  when they join; a member admin joins in their campaign role. The user is blocked (role 0)
  once they leave the admin groups, and at the table's next load. Tested against the fake.

## Join (server-side)

- `POST /play/<n>/join`, `content-type: application/x-www-form-urlencoded` (JSON works
  too), body `action=join&userId=<id>&password=<pw>`.
- Required header: `Origin` equal to `<protocol>://<Host>` of the request (or
  `Sec-Fetch-Site: same-origin`); otherwise `400 {"error":"The request could not be
  processed."}`.
- Success: `200 {"request":"join","status":"success","message":"JOIN.LoginSuccess",
  "redirect":"/play/<n>/game"}`. A wrong password or a blocked user is refused (code
  401 in Foundry's source; the tests check only the refusal). After 10 failures in 5 minutes per user and
  device, 429 with `Retry-After`.
- Cookies: `session=<id>` is set twice; the **last** one is valid (Max-Age 86400,
  `Path=/`, HttpOnly, `SameSite=Strict`, `Secure` only with TLS or `proxySSL`). Also
  `device-<userId>` (30 days).
- Handoff: the portal answers the player's request with `302 /play/<n>/game` and
  `Set-Cookie: session=<id>; Path=/play/<n>/; HttpOnly; SameSite=Strict`. Tried in
  `04-proxy.test.ts` and in Chromium, for two tables in one browser.
- Sessions live in Foundry's memory: after a restart every old session is gone and the
  player needs a new handoff.
- A member whose join is refused (their password was changed in Foundry) gets the derived
  password back once: under the table's lock the portal sends `{_id, password}` over its
  Gamemaster socket (below) and joins again. A second refusal is shown to the player and
  logged by name. Tried against the fake only.
- Before a load, a portal user whose stored document has no hash (a cleared password) gets
  the derived password, as one whose hash does not match.

## Proxy

- `/play/<n>/...` goes to table n's socket, HTTP and WebSocket upgrades.
- Rewrite every `Set-Cookie` path to `/play/<n>/`.
- Keep `Host` and `Origin` as the browser sent them. Behind TLS, forward
  `X-Forwarded-Proto: https` (to verify in the portal; Foundry trusts proxy headers in
  socket mode).
- No idle timeout on upgraded connections. Foundry pings every 20 s.
- Forward Foundry's `session` cookie only with the portal session of the person the
  portal's join handed it to (kept in memory per table, gone with the table's process);
  strip any other. Foundry then sees no session and sends the browser to its join page,
  which the proxy refuses. Sign-in and sign-out clear `session` on every `/play/<n>/` path.
  The portal closes an upgraded connection once its person may no longer play there.
  This relies on Foundry keeping the join's session while the person plays: on 14.371 the
  game page and the game socket set no other (contract test, tried on 2026-12-20).
- Block for players: `/play/<n>/join`, `/play/<n>/setup`, `/play/<n>/auth`,
  `/play/<n>/license`, and Foundry's admin-only views `/play/<n>/create`,
  `/play/<n>/update` and `/play/<n>/quit`. Admins (the emergency admin and admins from
  Directory groups) reach `/play/<n>/setup` only; the rest of this list is blocked for them too. `/play/<n>/players` and
  `/play/<n>/upload` stay open: Foundry checks the role there (to verify against the real
  Foundry in Task 15).

## Status

- `GET /play/<n>/api/status`, no session needed:
  `{"active":true,"version":"14.371","world":"<id>","system":"dnd5e",
  "systemVersion":"6.1.2","users":<connected>,"uptime":<ms>}`; without a world
  `{"active":false,"version":"14.371"}`. `uptime` is milliseconds since the world was
  launched.
- `users` counts signed-in users with an open socket. A socket without a valid session is
  not counted. It rose and fell at once on connect and on a clean disconnect. An unclean
  drop (sleep, lost network) was not tried; with `pingTimeout` 600 s such a player may
  stay counted for up to about 10 minutes.
- "Table in use" means `users > 0`. The portal's own Gamemaster socket counts too, so the
  portal opens it only for a change and closes it right after.

## Live user changes

- Socket.IO, path `/play/<n>/socket.io`, WebSocket only, `cookie: session=<id>` of a
  Gamemaster, `Origin` as for POSTs.
- Create: `emit("modifyDocument", {type: "User", action: "create", operation: {data:
  [{_id, name, role, password}], keepId: true, modifiedTime: <ms>, render: true}}, ack)`.
  The password is sent in plain text over the local socket; Foundry hashes it. The ack's
  `result[0]._id` is the new id; errors come as `ack.error`. Other connected players get
  the change as a `modifyDocument` event without the password (tried).
- Update (block): `{type: "User", action: "update", operation: {updates: [{_id, role:
  0}], diff: true, modifiedTime: <ms>, render: true}}`. Foundry then disconnects the
  user's open socket ("io server disconnect"), their old session no longer opens `/game`,
  and a new join is refused.
- Read: `{type: "User", action: "get", operation: {query: {}, broadcast: false}}` from a
  Gamemaster's socket answers `result` with every user document, `password` and
  `passwordSalt` as empty strings (tried on 14.371).
- `flags` given on create are kept: they come back in `get` and are on disk after the stop.
  An update `{_id, flags: {...}}` with `diff: true` merges into the stored flags (tried on
  14.371).
- Update with a password: `{_id, role: 0, password}` blocks the user as above (socket
  dropped, join refused, also with the new password); `{_id, role: 1, password: <new>}`
  lets them join with the new password and not the old one. Foundry hashes the password
  (tried on 14.371).
- An update that changes nothing answers `result: [{_id}]`; one of an unknown id answers
  `error.message` "Cannot read properties of undefined (reading '_id')" (tried once on
  14.371; not in the contract tests).
- The Gamemaster socket needs a Gamemaster user's session. Use a dedicated portal user
  (role 4), not a person's, or that person shows as online while the portal works.

## License

- `POST /play/<n>/license` with `licenseKey`, then a second POST to accept the EULA
  (anything without `decline`; `decline` clears the key and quits).
- Result: signed `Config/license.json`.
- Each table gets its own license key. Running two tables on one key is the spec's
  anti-goal. The spike copied one `license.json` to a second table only to learn how the
  file behaves (it started, on the same machine); the portal must not do that.

## Setup

- Set an administrator password from a generated secret, so "Return to Setup" is not
  open. Players never see it. Foundry reads `Config/admin.txt` once at start: the hex of
  `pbkdf2(password, passwordSalt, 1000, 64, "sha512")`, with `passwordSalt` from
  `options.json`. Written before the start, it closes setup (tried, `docs/tried.md`):
  `GET /setup` sends to `/auth`; `POST /auth {adminPassword}` answers 401 for a wrong
  password and `302 /setup` with an admin `session` for the right one; `POST /setup`
  without the right `adminPassword` in the body answers 401.
- Without an admin password every request counts as admin (`authenticateAdmin` returns
  success when none is set), so this is required, not optional.
- Open question for plan 2: `externalAdminAuth` (off by default) takes the admin identity
  from the headers `x-admin-user` and `x-admin-secret` instead of the form, needs
  `adminUsername`, `adminPassword` and a Unix socket or TLS, and switches the `session`
  cookie to `SameSite=Lax`. It could let the portal act as admin without a form; it was
  not tried. The proxy must strip these headers from players' requests either way.

## Egress

- Run time: `api.foundryvtt.com` (license signing `/_api/license/sign/`, update check
  `/_api/license/check/`, package auth; Foundry's code builds these on
  `https://api.foundryvtt.com`), `ip.foundryvtt.com` (IP discovery; not used with
  `--noipdiscovery`).
- Release download by the portal: `foundryvtt.com` with the owner's account (sign-in at
  `/auth/login/`, then `/releases/download?build=<build>&platform=node&response_type=json`
  returns `{url}`), then `r2.foundryvtt.com` (the zip at that signed URL, valid about 5
  minutes). Built against a fake site; not yet tried against the real one.
- Foundry's own updater uses `api.foundryvtt.com` `/_api/license/download/` instead (it
  needs a signed license, so it cannot do a first install). The portal does not use it.
- Systems and modules from GitHub releases: `github.com` (module manifests also on
  `raw.githubusercontent.com`), then `release-assets.githubusercontent.com` or
  `objects.githubusercontent.com`.
- Image build only: `nodejs.org`.
- Through the outbound proxy. Under OpsTend every request leaves through its egress proxy,
  given as `HTTPS_PROXY`, `HTTP_PROXY` (also lower case) and `NO_PROXY`. Node's `fetch` ignores
  them by default.
  - The portal sets a proxy-aware global dispatcher (undici `EnvHttpProxyAgent`) when one is
    set, in `src/egress.ts`. That covers the downloads above and the OIDC discovery.
  - Foundry's process gets the same variables and `NODE_USE_ENV_PROXY=1`. Foundry 14.371 makes
    its calls to `api.foundryvtt.com` (license, update check, packages, downloader) with Node's
    global `fetch` (`common/utils/http.mjs`), which Node 24 then sends through the proxy. Its
    only `https.request` is the IP discovery, which `--noipdiscovery` turns off. Read in the
    code; not yet tried against the real site.
