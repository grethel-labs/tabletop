# Releasing tabletop

Releases follow the Grethel Labs release rules
([grethel-labs/.github, actions/README.md](https://github.com/grethel-labs/.github/blob/main/actions/README.md)).
Nobody tags by hand: `.github/workflows/release.yml` decides on every push to `main`.

## How a release is decided

- Pull request titles are Conventional Commits (`feat:`, `fix:`, `docs:`, …); a squash
  merge makes the title the commit. `fix:` gives a patch, `feat:` a minor version,
  `!` or `BREAKING CHANGE` a major version.
- Every pull request carries exactly one label: `release:none`, `release:patch`,
  `release:minor` or `release:major` (the PR check refuses anything else).
  `release:none` holds a change back from releasing; the others raise the bump to at least
  that level.
- The first release is 0.1.0. tabletop's 0.x releases are **not** pre-releases: OpsTend
  finds only the latest release of a repository, so every release is published as the
  latest.

## What a release run does

1. **checks**: the whole of `check.yml` again on the merged commit.
2. **plan**: the shared `release-plan` action reads the commits and labels since the last
   tag and says whether there is a release and which version.
3. **image** (amd64 on `ubuntu-24.04`, arm64 on `ubuntu-24.04-arm`): builds the image,
   tries it sealed with `scripts/ci-container.sh` (OpsTend's sandbox settings, no network,
   read-only, stop within 30 s), checks it says its version, then pushes exactly that
   build to `ghcr.io/grethel-labs/tabletop` by digest. It refuses the stand-in
   `scripts/stub-portal`.
4. **manifest**: one index for both architectures tagged `<version>` (no `latest`),
   signed with cosign (keyless), a CycloneDX SBOM attached as an attestation, build
   provenance; then `scripts/release-adapter.sh` writes `opstend-adapter.yaml` with the
   image as `ghcr.io/grethel-labs/tabletop:<version>@sha256:<digest>`.
5. **files** (amd64): the host bundle (`scripts/bundle.sh`), the LXC template
   (`scripts/build-lxc.sh`), the VM image (`scripts/build-vm.sh`), and a boot of that VM
   image in QEMU with cloud-init settings until `/healthz` answers (`scripts/ci-vm.sh`).
   It refuses a bundle with the stand-in portal.
6. **publish**: the shared `release-publish` action makes the release `tabletop
   <version>` with the files below, `SHA256SUMS`, Sigstore signatures and provenance for
   each file, and moves the major tag (`v0`, `v1`, …).

| File | What it is |
| --- | --- |
| `opstend-adapter.yaml` | The OpsTend adapter, image pinned by digest |
| `tabletop-<v>.tar.gz` | Host bundle for `bin/service` ([install-host.md](install-host.md)) |
| `tabletop-<v>-lxc-amd64.tar.zst` | Proxmox LXC template, installed, no settings |
| `tabletop-<v>-vm-amd64.qcow2` | Debian 13 cloud VM image, installed, no settings |
| `tabletop-<v>-image.cdx.json` | CycloneDX SBOM of the linux/amd64 image |

None holds a Foundry VTT file, a license or a secret.

## A dry run

Run the workflow by hand (Actions → Release → Run workflow, on `main`). It builds and
tries everything as a release would, with version `0.0.0-dry`, and pushes and publishes
nothing. Its files stay as workflow artifacts for seven days: `dry-run-files` (bundle,
LXC, VM) and `dry-run-image-amd64`/`-arm64` (`docker save` of the image, zstd).

## After a release

- Read every job of the run; check the release is not marked as a pre-release
  (`gh release view v<version>`).

- Check the image:

  ```bash
  cosign verify ghcr.io/grethel-labs/tabletop:<v>@sha256:<digest> \
    --certificate-identity https://github.com/grethel-labs/tabletop/.github/workflows/release.yml@refs/heads/main \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com
  gh attestation verify oci://ghcr.io/grethel-labs/tabletop:<v>@sha256:<digest> -R grethel-labs/tabletop
  ```

- Download the files and run `sha256sum -c SHA256SUMS`.

- Copy the image line of the released `opstend-adapter.yaml` back into
  `integration/opstend/adapter.yaml` in a `release:none` pull request, so `main` names the
  released image.
