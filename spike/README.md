# Foundry spike

Throwaway checks of the Foundry behaviour the tabletop portal relies on. Not product
code; see `docs/superpowers/plans/2026-12-12-foundry-spike.md`. Nothing from Foundry is
committed: the release, data, worlds, licenses and logs live under `.local/` (git-ignored).
Findings so far are in `NOTES.md`.

## Where it runs

Foundry 14 needs Node.js 24 or 26, on Linux for the portal later. The spike runs in a
disposable LXC on cn-0001 (VMID 9601, `tabletop-spike`, 10.94.0.60 on the lab bridge
`vmbr9400`), with this repository's `spike/` copied to `/srv/tabletop/spike/` and Foundry
unpacked to `/srv/foundry/14.371/` (`FOUNDRY_DIR`; never under a dot folder, see
NOTES). The LXC can be destroyed when the spike is done: `pct destroy 9601`.

## What the owner does by hand

1. **Get Foundry.** On foundryvtt.com, under your profile's purchased licenses, choose
   version **14.371**, operating system **Node.js**, and download the zip. It is unpacked
   to `/srv/foundry/14.371/` in the LXC, so that `main.js` is there.
2. **License and EULA** (when asked): while table 1 runs, open the tunnel the agent gives
   you (it forwards a local port to table 1's Unix socket), enter your license key on
   `/play/1/license` and accept the EULA there.
3. **A probe user** (when asked): in the running test world, as Gamemaster, create a user
   `probe` with any password in User Management.

## Running

```sh
cd /srv/tabletop/spike && npm install && npx tsx --test test/
```

Each table listens only on a Unix socket, `.local/tables/<n>/foundry.sock`, under the route
prefix `/play/<n>`; it opens no TCP port. The proxy listens on `127.0.0.1:8080`.
