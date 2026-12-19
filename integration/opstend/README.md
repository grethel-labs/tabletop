# OpsTend integration

[adapter.yaml](adapter.yaml) lets OpsTend install tabletop as one application with one
service, `portal`. OpsTend finds it on its own: the repository is public, has the topic
`opstend-service`, and every release attaches the adapter as `opstend-adapter.yaml` with
the image `ghcr.io/grethel-labs/tabletop:<version>@sha256:<digest>`. The file in this
folder names the placeholder `:unreleased`; only a release's copy can be installed.

## What the adapter asks for

| Item | Value |
| --- | --- |
| Image | `ghcr.io/grethel-labs/tabletop`, amd64 and arm64, runs as UID 1000 with a read-only root |
| Port | 8080, plain HTTP, `exposure: lan` |
| Volumes | `data` at `/data` (backed up: campaigns, tables, the portal's state); `cache` at `/data/cache` (not backed up: the Foundry release and packages, downloaded again) |
| Directory | `uses: directory` with `scope: read`: OpsTend makes a read-only FreeIPA account and gives `OPSTEND_DIRECTORY_*`; the portal reads them itself |
| Network | `egress: allowlist`: `foundryvtt.com`, `api.foundryvtt.com`, `r2.foundryvtt.com`, `github.com`, `raw.githubusercontent.com`, `release-assets.githubusercontent.com`, `objects.githubusercontent.com` |
| Resources | 2 CPUs, 2560 MB (two tables of about 1 GB, plus 512 MB), 20 GB |
| Check | `GET /healthz` answers 200 `{"ok":true}` |

Settings are those of the design's interface I2 with the same names, each in the
variable `TABLETOP_<NAME>`. Secrets: `license_keys`, `foundry_username`,
`foundry_password`, `admin_password` (entered by the owner), `portal_key` (made by
OpsTend) and `oidc_client_secret`. The `ldap_*` settings are left out: under OpsTend the
Directory comes from `uses`.

## What only the owner does

OpsTend refuses two things in an adapter it finds on GitHub, so they are steps for a
person:

1. **Publishing.** An adapter may not ask for `exposure: public`. After installing,
   publish port 8080 under the portal's host name with **Settings → Public access**,
   limited to the address ranges of your networks (LAN, VPN), optionally with sign-in in
   front. Then set **Address of the portal** (`public_url`) to `https://<that name>`.
2. **The sign-in host.** A public adapter cannot name your fleet's sign-in host. Add it to
   the application's allowed hosts at installation. If that name resolves to a private
   address, or the public entry runs on the same host as tabletop, the outbound proxy
   cannot reach it.

And, as for any application that signs in through the fleet:

3. In the Directory panel, add the group `tabletop` and its members. They also need to be
   able to sign in to the identity service.
4. Run the identity service's action `client-key-add tabletop
   https://<portal name>/signin/oidc/callback`, and enter the issuer, client id and
   secret it prints as `oidc_issuer`, `oidc_client_id` and `oidc_client_secret`.
5. Sign in to the portal as `admin` and accept Foundry's license agreement for each
   table. The portal never accepts it alone.

## In OpsTend's sandbox

OpsTend first runs a found adapter in a sandbox: no network, no Directory, a throwaway
value for every required secret, no `public_url`. The portal starts there and answers
`/healthz`; a failed download or an unusable license key is a state on its admin page,
not a stop. CI starts the image the same way ([scripts/ci-container.sh](../../scripts/ci-container.sh),
[scripts/ci-podman.sh](../../scripts/ci-podman.sh)).

## How it is checked

[scripts/checks/adapter.test.mjs](../../scripts/checks/adapter.test.mjs) validates the
adapter against [adapter.schema.json](adapter.schema.json), a copy of OpsTend's adapter
schema from OpsTend 1.66.1 (`docs/reference/adapter.schema.json`), and against the
design's interfaces I2 and I5.

## What was tried

Not yet: the adapter has not been found, tried in a sandbox, approved or installed by a
running OpsTend. That happens with release 0.1.0.
