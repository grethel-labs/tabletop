<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/logo-dark.svg">
    <img src="assets/brand/logo-light.svg" alt="tabletop by Grethel Labs" width="312">
  </picture>
</p>

<p align="center"><b>Foundry VTT campaigns and tables for a fleet run by OpsTend, with the fleet's sign-in.</b></p>

The group signs in with the account it already has in the fleet, sees its campaigns, loads
one onto a table and joins with one click. The portal runs the owner's own Foundry VTT: it
downloads the release with the owner's foundryvtt.com account, runs one Foundry process per
license key (a *table*), and lets members of a Directory group load their campaign onto a
free table. Nobody needs a Foundry password: the portal signs people into the world as
themselves. No Foundry file, no game content and no license is in this repository or in
any of its releases.

**Status: first release, 0.1.0.** The portal is on `main`: sign-in, campaigns, tables, the
gated proxy and the admin page. It is tried end to end against Foundry 14.371
in a test container; [tried.md](docs/tried.md) says how, and what is covered only by tests
against fakes (among them OIDC, FreeIPA and OpsTend's gateway). The delivery (image,
OpsTend adapter, host installer, LXC and VM builds, releases) is tried in CI with the
built portal, without Foundry. Nothing has run on a fleet yet.

[OpsTend adapter](integration/opstend/README.md) · [Host install](docs/install-host.md) ·
[Container](docs/container.md) · [Design](docs/design-delivery.md) ·
[Releasing](docs/releasing.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/06-campaigns-dark.png">
    <img src="docs/screenshots/02-campaigns.png" alt="The campaign list: three campaigns, one playing on table 1 with a Join button, the others with a table picker and Load; below, the tables and a form for a new campaign" width="800">
  </picture>
</p>

## What it is for

- **Sign in with the fleet's account.** By password against the Directory (FreeIPA,
  LDAPS only) or through the fleet's sign-in service (OpenID Connect). Only members of
  one Directory group (`tabletop` by default) get in, both ways; membership is checked
  again while they play. Only direct members count: add people to the group itself, not
  through a subgroup (a group of subgroups only shows "directory unavailable" on the
  admin page). The names `admin` and `tabletop-portal` are reserved, so the Directory's
  own `admin` cannot sign in to the portal, also not through an admin group.
- **Admins from the fleet.** Direct members of the admin groups (`opstend-admins` by
  default, the group OpsTend maps to its administrators) sign in the same two ways and
  run the portal; they get in even when they are not in the players' group. A group
  that does not exist counts as empty, and the admin page names it.
- **Campaigns and tables.** Members create campaigns, add other members, load a campaign
  onto a free table and join from the browser. A loaded table is not taken from the
  people playing on it; an admin can unload it.
- **One license key, one table.** Each key runs in exactly one place. An admin accepts
  Foundry's license agreement on the admin page; the portal never accepts it alone.
- **An emergency admin.** `admin` with a password of its own, for when the Directory or
  the sign-in service is down. Under OpsTend, OpsTend makes the password and keeps it;
  an OpsTend administrator reveals it (recorded) only when it is needed.

## Tables and the admin page

`/admin` is for admins: members of the admin groups and the emergency admin. It shows,
for each table, its license state, the loaded campaign and who is on it; the progress of
the Foundry release, the dnd5e system and the licenses; when the group's members were
last checked; and the tail of the logs. From there an admin can:

- **accept Foundry's license agreement.** The page shows the release's own
  `license.html`; the acceptance is recorded with who and when. No table's license is
  signed before that;
- **force a table to unload**, also with players on it;
- **install a module** from its GitHub manifest URL;
- **upload the Foundry release** as a zip (200–300 MB, at most 1 GiB), offered only after
  the download from foundryvtt.com has failed.

A table shows **Not ready yet** and loads nothing until the release, the dnd5e system and
its license are ready.

**License states** on `/admin` and in `ctl status`: no key yet, key applied (EULA not
signed), signed, and two that keep a table off without stopping the portal:

- `duplicate-key`: the settings name the same key (spaces, dashes and case aside) for an
  earlier table too. The first table with that key runs; this one stays off.
- `key-changed`: the key in the settings is not the one the table's license was signed
  for. The table does not start until an admin uses **Reset license** on `/admin`, with
  the table free: the old `license.json` goes to the trash, the new key is applied and
  signed under the accepted license agreement, and the audit log records it.

**Running worlds.** When the portal cannot update the users of a running world (live
sync), the table shows a warning on `/admin` and in `ctl status` until a later update
works.

**Sessions.** A new emergency password signs the emergency admin out. People who leave
the group are signed out at the next membership check; so are admins who leave the admin
groups, who come back as players at their next sign-in if they are still in the group.

**Campaigns.** A deleted campaign goes to the trash and is removed after 30 days; the
portal checks at start and daily. A campaign's owner who leaves the group is shown as
"removed" and blocked in Foundry, but stays the owner: only the Directory check removes an
owner. When the owner comes back, a game master or an admin can make them game master
again, nothing more.

**From OpsTend**, two actions talk to the running portal: **Show the tables** (only reads)
and **Unload all tables** (recorded in the audit log with the actor `ctl`). Outside
OpsTend: `node dist/ctl.js status|unload-all` beside the portal.

## Screenshots

With test data and a fake Foundry. The pages follow the browser's light or dark scheme.

| | |
| --- | --- |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/07-sign-in-dark.png"><img src="docs/screenshots/01-sign-in.png" alt="The sign-in page" width="400"></picture> | <img src="docs/screenshots/03-campaign.png" alt="A campaign's page: its title, members with their roles, and delete" width="400"> |
| **Sign in** with the fleet's account; the emergency admin below | **A campaign**: title, members and their roles, delete (to the trash) |
| <img src="docs/screenshots/04-table-busy.png" alt="A refusal: people are playing at that table" width="400"> | <img src="docs/screenshots/05-admin.png" alt="The admin page: Foundry release, dnd5e, the accepted license agreement, the tables with their licenses" width="400"> |
| **A busy table** is not taken from the people playing on it | **The admin page**: release, dnd5e, the license agreement, tables and licenses |

## What exists

| Path | What it is |
| --- | --- |
| [`spike/`](spike/), [`docs/foundry-contract.md`](docs/foundry-contract.md) | how the portal drives Foundry 14.371, tried against the real release |
| [`container/`](container/) | the image `ghcr.io/grethel-labs/tabletop`: Debian 13, Node.js 24.24.0, UID 1000, read-only root, `/data`, `tini` ([container.md](docs/container.md)) |
| [`integration/opstend/`](integration/opstend/) | the OpsTend adapter, one service `portal` with `uses: directory` |
| [`bin/service`](bin/service) | the host installer for Debian 13 under systemd ([install-host.md](docs/install-host.md)) |
| [`scripts/`](scripts/) | the host bundle, the LXC template and VM image builds, and the CI trials of each |
| [`docs/tried.md`](docs/tried.md) | what of the portal was tried on the real Foundry, and what was not |
| [`docs/delivery-tried.md`](docs/delivery-tried.md) | what of the delivery was tried live on Proxmox, and what was not |
| [`.github/workflows/`](.github/workflows/) | checks on every pull request, releases by label ([releasing.md](docs/releasing.md)) |

## Run it

**With OpsTend** (the intended way): OpsTend finds tabletop in its list of services once a
release exists. Install it, then do the owner's steps in
[integration/opstend/README.md](integration/opstend/README.md): publish the port under a
host name for your address ranges, add the sign-in host to the allowed hosts, make the
group in the Directory panel and the sign-in client with the identity service.

**On a Debian 13 host, LXC or VM:** download the bundle of a release, write the settings
and run the installer:

```bash
tar -xzf tabletop-<version>.tar.gz
cd tabletop-<version>
cp examples/tabletop.env my.env   # replace every FAKE value
sudo bin/service apply --config my.env
bin/service health
```

Each release also has a Proxmox LXC template and a cloud VM image with the release
installed and no settings ([install-host.md](docs/install-host.md)).

**As a container:** see [container.md](docs/container.md).

## Settings

Every setting is the environment variable `TABLETOP_<NAME>`. Under OpsTend they are the
application's settings and the Directory comes from OpsTend.

| Name | Default | What it is |
| --- | --- | --- |
| `license_keys` | – | Foundry license keys, comma-separated; one table per key (secret) |
| `foundry_username`, `foundry_password` | – | the foundryvtt.com account that downloads the release (secret) |
| `foundry_version` | `14.371` | the Foundry build |
| `admin_password` | – | the emergency admin `admin`, at least 16 characters (secret; OpsTend makes it) |
| `portal_key` | – | root of sessions and derived passwords, at least 16 characters (secret; OpsTend makes it) |
| `public_url` | – | the address people open, `https://…`; needed for OpenID Connect, and behind TLS (always under OpsTend) also without it: the cookies' `Secure` flag and the `X-Forwarded-Proto` sent to Foundry follow it only |
| `group` | `tabletop` | the Directory group whose members may sign in |
| `admin_groups` | `opstend-admins` | Directory groups, comma-separated, whose direct members are admins; empty: only the emergency admin |
| `trusted_proxies` | – | CIDRs the reverse proxy connects from; only their forwarded headers are believed. Without it every client shares the proxy's address for the sign-in limit (under OpsTend: [integration/opstend/README.md](integration/opstend/README.md)) |
| `oidc_issuer`, `oidc_client_id`, `oidc_client_secret` | – | from the identity service's `client-key-add` |
| `ldap_url`, `ldap_bind_dn`, `ldap_bind_password`, `ldap_user_base`, `ldap_group_base`, `ldap_ca` | – | Directory access outside OpsTend; `ldaps://` only, `ldap_ca` is PEM text or a path |
| `membership_refresh_minutes` | `15` | how often membership is checked again |
| `port` | `8080` | plain HTTP |

## Tried and not tried

Tried in CI on every pull request, with fake settings and the built portal (no Foundry,
no Directory):

- the image on amd64 and arm64: sealed as OpsTend's sandbox runs it (read-only, no
  capabilities, no network, throwaway secrets), `/healthz`, no secret in the log, stop
  within 30 s with a process that ignores `SIGTERM`, a restart on the same data, writes
  only to `/data` and `/tmp`, exit 2 for an invalid setting; under rootless Podman with
  OpsTend's options, and the adapter's actions (`status`, `unload-all`) in a one-off
  container beside it, the way OpsTend runs them;
- the adapter against OpsTend 1.66.1's adapter schema and the design's interfaces;
- `bin/service` on amd64 and arm64 as root under systemd: install, again unchanged,
  health, status, backup and restore, an unhealthy upgrade that goes back, stop with no
  process left, destroy and purge;
- the LXC template built; the VM image built and **booted in CI's QEMU** with cloud-init
  settings until `/healthz` answers. The VM image has not been booted on Proxmox.

Not tried: a table loaded in any of these (CI has no Foundry; the portal's own tests stop
a fake Foundry that ignores `SIGTERM`), OpsTend finding and installing tabletop, and
anything on the real fleet.

## Security

Secrets (license keys, the Foundry account, the admin password, the portal key, the OIDC
secret) come only from settings at run time and never appear in a log, an error, the
image or a release file. The image runs without root, capabilities or a writable root
file system. Report vulnerabilities privately, as [SECURITY.md](SECURITY.md) says.

## Releases

Releases are made by [release.yml](.github/workflows/release.yml) from the pull requests'
Conventional Commit titles and `release:*` labels: a signed multi-arch image, the OpsTend
adapter pinned by digest, the host bundle, the LXC template and the VM image
([releasing.md](docs/releasing.md)). The first release is 0.1.0.

## Licence

Apache-2.0 ([LICENSE](LICENSE)); the marks are described in [branding.md](docs/branding.md). Foundry Virtual Tabletop is a product of Foundry Gaming
LLC under its own license; tabletop contains none of it and needs your own license key.
