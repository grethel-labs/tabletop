# Changelog

Releases are published by `.github/workflows/release.yml` on every merge to `main` that
calls for one; the notes of each [GitHub release](https://github.com/grethel-labs/tabletop/releases)
are the changelog from then on, written from the Conventional Commit titles of the merged
pull requests ([rules](https://github.com/grethel-labs/.github/blob/main/actions/README.md)).
This file keeps the history before that.

## Before 0.1.0

What the first release, 0.1.0, is made of:

- The portal: sign-in with LDAP, OpenID Connect and an emergency admin; campaigns and
  their members; tables with one license key each, loaded and unloaded from the browser;
  the gated proxy into Foundry; the admin page (license agreement, licenses, modules, the
  release upload, force unload); the control socket (`dist/ctl.js`). Tried against
  Foundry 14.371 (`docs/tried.md`).
- Delivery: the image `ghcr.io/grethel-labs/tabletop` (Debian 13, Node.js 24.24.0, UID
  1000, read-only root, `tini`), the OpsTend adapter (`integration/opstend/`) with the
  actions `status` and `unload-all`, the host installer `bin/service`, the Proxmox LXC
  template and the VM image, tried in CI with the built portal and in part live on
  Proxmox (`docs/delivery-tried.md`); checks on every pull request and releases by
  label.
- The marks (`assets/brand/`, `docs/branding.md`).
- The Foundry spike and the portal's Foundry contract (`spike/`, `docs/foundry-contract.md`).
- Design for finishing tabletop and delivering it through OpsTend (`docs/design-delivery.md`).
