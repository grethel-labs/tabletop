# The container image

`ghcr.io/grethel-labs/tabletop:VERSION`, for amd64 and arm64, built by
[release.yml](../.github/workflows/release.yml) from [container/Dockerfile](../container/Dockerfile):
Debian 13 (pinned by digest), Node.js 24.24.0 from nodejs.org (checked against
[container/node.sha256](../container/node.sha256)), `tini` as PID 1, and the built portal
(`dist/` with its production dependencies, no sources, no tests). There is no `latest`
tag; name a release by version, or better by digest, as the OpsTend adapter of each
release does. Each release's image is signed with cosign and carries a CycloneDX SBOM and
build provenance ([releasing.md](releasing.md#after-a-release)).

No Foundry VTT file, license or setting is in the image. The portal downloads Foundry into
`/data/cache` with the owner's account at run time.

## What the container expects

| | |
| --- | --- |
| User | 1000:1000, not root. No capabilities (`--cap-drop=ALL`) |
| Root file system | read-only (`--read-only`), with a writable `/tmp` (a tmpfs; 64 MB is enough) |
| Data | `/data` (back this up: campaigns, worlds, the portal's state) and `/data/cache` (Foundry releases and packages; comes back by downloading) |
| Port | 8080, plain HTTP; put HTTPS in front |
| Memory | about 1 GB per table plus 512 MB |
| Outbound | `foundryvtt.com`, `api.foundryvtt.com`, `r2.foundryvtt.com` (Foundry), `github.com`, `raw.githubusercontent.com`, `release-assets.githubusercontent.com`, `objects.githubusercontent.com` (game system packages), and the sign-in service and the Directory you configure |
| Stop | `SIGTERM`; the portal unloads every table and exits within 30 s (give the runtime 35 s) |

A volume must be writable by UID 1000. Named volumes of Podman and Docker are (they take
the owner from the image); a bind-mounted folder must be given to 1000 first.

## Run it

```bash
docker run -d --name tabletop \
  --read-only --tmpfs /tmp:rw,size=64m --cap-drop ALL --security-opt no-new-privileges \
  --memory 2560m --stop-timeout 35 \
  -v tabletop-data:/data -v tabletop-cache:/data/cache \
  --env-file tabletop.env -p 8080:8080 \
  ghcr.io/grethel-labs/tabletop:<version>
```

`tabletop.env` holds the settings as `TABLETOP_*` lines, as in
[examples/tabletop.env](../examples/tabletop.env) (the [README](../README.md#settings) lists
them). Do not set `TABLETOP_DATA_DIR` or `TABLETOP_CACHE_DIR`; the image sets them. For
`TABLETOP_LDAP_CA` give the PEM text, or mount the file and give its path.

The container answers `GET /healthz` with `{"ok":true}` once it listens. It also starts
without internet, without a sign-in method and with a license key that does not work: those
become states on the admin page, not a stop. A malformed setting stops it with exit code 2
and a message that names the setting, never its value.

## Under OpsTend

OpsTend runs the image with its own options (rootless Podman, `--userns=auto`, read-only
root, a 64 MB `/tmp`) and gives the Directory through `OPSTEND_DIRECTORY_*`, which the
portal reads itself. See [integration/opstend/README.md](../integration/opstend/README.md).

## Tried

In CI on every pull request, on amd64 and arm64 runners, with fake settings and the built
portal, without Foundry ([ci-container.sh](../scripts/ci-container.sh), [ci-podman.sh](../scripts/ci-podman.sh)):

- runs as 1000:1000 under `tini`, with the OCI labels `source`, `revision` and `version`;
  nothing but `PATH`, `NODE_ENV` and the two data directories in its environment;
- no Foundry, license, key or `options.json` file in it; no sources, tests or spike; the
  marks the portal serves in `/app/assets/brand/`;
- sealed as OpsTend's sandbox runs it (read-only, no capabilities, no network, a
  throwaway 48-hex value for each secret): `/healthz` answers, the log says it listens and
  holds no secret value;
- `SIGTERM` stops it with exit 0 within 30 s, also with a process in the container that
  ignores `SIGTERM`; no zombie; it starts again on the same data. That the portal stops
  its Foundry processes is the portal's own test (`test/main.test.ts`);
- with a writable root it still writes only to `/data` and `/tmp`;
- a missing `admin_password` stops it with exit 2, naming the setting and no value;
- under rootless Podman with OpsTend's options, and a one-off container beside it the way
  OpsTend runs actions (`--userns=container:`, `--volumes-from`), which sees `/data`
  writable as UID 1000; the adapter's `status` and `unload-all` there answer in OpsTend's
  panel envelope.

Not tried: a table loaded in the image (CI has no Foundry), and the image on a fleet.
