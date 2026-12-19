# Changelog

Releases are published by `.github/workflows/release.yml` on every merge to `main` that
calls for one; the notes of each [GitHub release](https://github.com/grethel-labs/tabletop/releases)
are the changelog from then on, written from the Conventional Commit titles of the merged
pull requests ([rules](https://github.com/grethel-labs/.github/blob/main/actions/README.md)).
This file keeps the history before that.

## Unreleased

- Delivery: the image `ghcr.io/grethel-labs/tabletop` (Debian 13, Node.js 24.24.0, UID
  1000, read-only root, `tini`), the OpsTend adapter (`integration/opstend/`), the host
  installer `bin/service`, the Proxmox LXC template and the VM image, each tried in CI
  with a stand-in portal; checks on every pull request and releases by label.
- The Foundry spike and the portal's Foundry contract (`spike/`, `docs/foundry-contract.md`).
- Design for finishing tabletop and delivering it through OpsTend (`docs/design-delivery.md`).
