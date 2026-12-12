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
  usually lost that way: the socket stays behind. `stop()` removes it. Whether a world is
  written cleanly on SIGTERM is checked in Task 3; the `QuitView` route is a candidate for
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
