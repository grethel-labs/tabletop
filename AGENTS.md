# Working in tabletop

- Inspect and preserve existing work before edits. Keep claims aligned with tested
  behavior: say what was tried, where, and what was not.
- No Foundry VTT file, game content, license or `Config/license.json` in Git, images,
  bundles, LXC or VM builds, logs or job output. Foundry is downloaded at run time with
  the owner's account; one license key runs in one place at a time.
- Secrets (license keys, the Foundry account, the admin password, the portal key, the
  OIDC secret, LDAP passwords) come only from settings at run time; never print them,
  not even in an error. Tests and CI use fake values.
- The interfaces between the portal and its delivery are fixed in
  [docs/design-delivery.md](docs/design-delivery.md) (I1–I7); a change there is agreed
  first, not made in passing.
- The image runs as UID 1000 with a read-only root and writes only to `/data` and `/tmp`.
  Do not add capabilities, root, or network access the sandbox does not have.
- Every GitHub action is pinned by commit; no `pull_request_target`. Every download is
  pinned by version and checksum (`container/node.sha256`, `scripts/debian-cloud.sha512`,
  the base image by digest).
- Before a push: `npm ci && npm run check && npm test` for the portal;
  `npm ci && npm test` in `scripts/checks` for the delivery files; `shellcheck` on every
  shell script. CI also builds and tries the image, the installer and the builds
  (`scripts/ci-*.sh`).
- The pull request title is a Conventional Commit and the PR carries exactly one
  `release:*` label; together they decide the release ([docs/releasing.md](docs/releasing.md)).
  Keep `README.md`, `docs/`, `integration/opstend/README.md` and `SECURITY.md` in step
  with behavior.
