# tabletop: Foundry VTT for a group, run by OpsTend

Status: design, waiting for approval. Date: 2026-12-12. Repository to create:
`grethel-labs/tabletop` (public, like the other Grethel Labs services).

## Intent

A group of friends plays D&D 5e on Foundry Virtual Tabletop, hosted in the owner's own
fleet, which OpsTend runs. Nobody should manage Foundry accounts, passwords, worlds or
servers by hand. People sign in with the account they already have in the fleet's
directory, see only the campaigns they belong to, and get into the game with one click.
The owner bought Foundry licenses; each license is one table that can run one campaign at
a time, so several campaigns can run in parallel.

The same project must be deliverable three ways: as a sealed container that OpsTend
installs from an adapter, and as a VM and an LXC on Proxmox.

## Goals

1. A web portal ("the portal") in front of Foundry:
   - sign-in with directory credentials over **LDAP** (FreeIPA, LDAPS) and with
     **OIDC** (authentik), each optional, at least one configured;
   - only members of the directory group (default `tabletop`) get in;
   - a list of the campaigns the person belongs to, the tables and what runs on them;
   - "Join" puts the person into the running Foundry world without a second sign-in.
2. Campaigns:
   - any member can create a campaign; the creator is its owner and a game master;
   - the owner adds other members of the group as players or as further game masters;
   - **only a campaign's members see it**;
   - a campaign is a Foundry world of the `dnd5e` system.
3. Tables (parallel play):
   - one table per configured license key; each table is one Foundry server process;
   - a member of a campaign may load it onto a table that is free, or on which nobody is
     connected (e.g. to look at their items), replacing what was loaded there;
   - a table with connected people cannot be taken over, except by the emergency admin;
   - a campaign runs on at most one table at a time.
4. Accounts in Foundry follow the directory and the campaign's member list: before a
   world starts, the portal writes its users (role Gamemaster for the campaign's game
   masters, Player for players) with random passwords nobody sees. People who left the
   group or the campaign are blocked in that world, their documents and characters stay.
5. A local **emergency admin** account (password from a secret) that sees and controls
   every campaign and table and works when the directory is down.
6. Secrets (Foundry account user name and password, license keys, LDAP bind password,
   OIDC client secret, emergency admin password) come from OpsTend, which keeps entered
   and generated secrets of applications in OpenBao (`opstend/apps/<app>/`, see OpsTend
   `docs/secrets.md`) and gives them to the container as environment variables. On a
   VM or LXC they come from a root-only environment file.
7. Reachable in the local network and over the fleet's VPN now; later through the web
   gateway (OpsTend's public entry). The portal works behind a TLS-terminating reverse
   proxy under one host name.
8. Three deliverables from one code base: OCI image + OpsTend adapter; host installer for
   Debian (systemd) used for VM and LXC; scripts that build a Proxmox LXC template and a
   VM image from that installer.

## Non-goals

- No Foundry binaries in the image, the repository or any artifact. The Foundry license
  forbids redistribution; the software is downloaded at first start with the owner's
  account.
- No changes to Foundry's core and no Foundry fork. Extending Foundry is limited to what
  a Foundry module can do, and only if a spike shows it is needed.
- No game content import (SRD libraries, AI item generation) in this project; that is a
  later project that builds on it.
- No public internet exposure in this version; the web gateway entry comes later.
- No user self-registration; membership comes only from the directory group.

## Anti-goals (would make it a failure even if it runs)

- A Foundry password that a person has to know, type or reset.
- A campaign visible to someone who is not its member (except the emergency admin).
- Two Foundry processes using the same license key, or more tables than licenses.
- A table taken away from people who are playing on it.
- Secrets in Git, logs, images or job output.
- The container getting a container runtime socket or other ways out of its seal.

## Constraints found in the fleet

- **OpsTend adapter** (`opstend/docs/reference/adapter.md`): 1–6 services; whole
  application at most 4 CPUs, 8 GB memory, 200 GB storage; settings of type `secret`
  are stored in OpenBao and passed as environment variables; volumes with `backup: true`
  are backed up; network `egress: allowlist` with `egress_hosts`; `lan: true` (decided by
  a person at installation) is needed to reach FreeIPA and authentik in the local
  network; port `exposure: lan` now, `public` later through the public entry; at least
  one test; up to 8 actions. Settings, secret settings, volume and service names must
  stay stable across adapter versions (`opstend/docs/adapters.md`).
- **`uses`** only offers `ai-model` and `vulnerability-data`; the directory and identity
  are not slots, so the portal connects to them itself from settings.
- **Directory** (`grethel-labs/directory`): FreeIPA with entitlement groups and a
  least-privilege LDAPS bind that sees only the entitled group and its members, verified
  for `identity-netbird` and `identity-wiki`. A `tabletop` entitlement group follows the
  same pattern. FreeIPA currently has problems that are being fixed; development and CI
  test against a local LDAP server fixture.
- **Identity** (`grethel-labs/identity`): authentik provides OIDC per application with
  per-app admission; today partly a scaffold. OIDC is implemented against the standard
  (Authorization Code with PKCE, discovery, JWKS) and tested against a local OIDC
  provider fixture.
- **House rules**: as in the other services (`inference`, `quality-guard`): `service.yaml`
  with the service contract, `AGENTS.md`, `README.md`, `SECURITY.md`, `CHANGELOG.md`,
  OpsTend adapter and its README in `integration/opstend/`, actions pinned by commit, the
  stable interface documented. The repository has to pass `quality-guard`. Documentation
  states what was built and tried, and what was not.
- **Foundry license**: one license allows one instance reachable by others at a time;
  only the host needs a license; players join in the browser for free.

## Approaches considered

- **A. One container; the portal supervises one Foundry process per license (chosen).**
  One sealed package with one data volume and one backup; container, VM and LXC run the
  same code (under systemd on VM/LXC); adding a license is a setting. Costs: the portal
  supervises processes; several Foundry instances share one origin, so their session
  cookies must be separated by path.
- **B. One container per license, portal beside them.** Clean separation per table, but
  the number of tables is fixed in the adapter, the tables would have to share a volume
  for worlds, the portal cannot start or stop sealed sibling containers, and VM/LXC would
  need a separate design.
- **C. The portal starts containers through a Podman socket.** Rejected: breaks the seal.

The owner chose A.

## Decisions taken in the conversation

- Name and place: `grethel-labs/tabletop`.
- Portal language: **TypeScript on Node.js** (Node is in the image for Foundry anyway;
  Foundry's world databases are LevelDB, written with `classic-level`, the library
  Foundry itself uses).
- Group: one directory group (default `tabletop`, a setting) for admission; per-campaign
  roles are kept by the portal, not in the directory.
- Loading rule, visibility rule, emergency admin: as in Goals.
- Secrets through OpsTend/OpenBao; the Foundry download uses the Foundry account user
  name and password; license keys are given explicitly (one secret setting holding a
  comma-separated list; the number of keys is the number of tables).
- Login: both LDAP and OIDC, as far as each works against the fleet's services.

## Design

### Runtime layout (container)

```
/data                      volume "data", backup: true
  campaigns/<id>/world/    the Foundry world of each campaign
  campaigns/<id>/meta.json owner, game masters, players, created, title
  shared/systems/          dnd5e and other systems, shared by all tables
  shared/modules/          modules, shared by all tables
  shared/assets/           uploaded maps and images, shared
  tables/<n>/              Foundry data path of table n: Config/, Logs/,
                           Data/worlds/<loaded world> -> link to campaigns/<id>/world
                           Data/systems, Data/modules -> links into shared/
  portal/                  portal state: sessions key, audit log, per-world passwords
/data/cache                volume "cache", backup: false: downloaded Foundry release
/opt/foundry               the unpacked Foundry release (from the cache, at start)
```

The portal is the container's main process. It listens on one port (8080, `exposure:
lan`). Foundry processes listen on loopback ports only and are reached through the
portal's reverse proxy under `/play/<n>/` (Foundry's `routePrefix`). The portal rewrites
the path of Foundry's session cookie to `/play/<n>/` so tables do not overwrite each
other's sessions. WebSocket upgrades are proxied.

### First start

1. Download the Foundry release for the configured major version (setting
   `foundry_version`, default 14) with the account credentials into `/data/cache`, unless
   that exact version is cached. Verify it is a Foundry Node.js release archive.
2. For each license key: create `tables/<n>/`, write the license, accept nothing on the
   owner's behalf that Foundry asks a person to accept (EULA acceptance is shown in the
   portal to the emergency admin on first sign-in and recorded; the portal does not
   click it silently).
3. Install the `dnd5e` system into `shared/systems` (pinned version from a setting
   default).

### Campaign and table lifecycle

- **Create**: the portal creates a world folder from the dnd5e system with a
  `world.json`, owner = the creator.
- **Load onto table n**: allowed if the person is a member of the campaign and table n is
  free or has zero connected users (read from Foundry's status endpoint, to be confirmed
  by the spike), or the person is the emergency admin. Steps: stop table n's process
  (graceful, timeout), link the world into `tables/<n>/Data/worlds`, write the world's
  users (below), start Foundry with that world launched, wait until it answers.
- **Unload**: stop the process, remove the link.
- A campaign loaded on one table cannot be loaded on another at the same time.

### Accounts in a world

Before a world starts, the portal opens its `users` LevelDB and makes it match the
campaign: one Foundry user per member (name = directory display name, a stable id
derived from the directory user id), role Gamemaster or Player, password random per
user and world, stored only in `/data/portal` encrypted with a key from a generated
secret. Removed members are kept but blocked (no password that anyone knows, no role
that can join). The emergency admin gets a Gamemaster user in every world when they
load or join it.

"Join" signs the person into Foundry for them: the portal posts Foundry's join form with
their user id and password server-side and hands the resulting session cookie to the
browser for `/play/<n>/`, then redirects there.

### Sign-in to the portal

- **LDAP**: LDAPS with the directory's CA (setting), bind with the entitlement group's
  bind DN and password (secret), search the user, bind as the user with their password,
  check membership of the group.
- **OIDC**: Authorization Code with PKCE (S256), discovery, JWKS, asymmetric signatures
  only; admission by a `groups` claim containing the group, or by authentik's per-app
  admission (then any valid token is a member).
- Membership is checked at every sign-in and refreshed in the background (interval
  setting); campaign member lists offer only current group members.
- **Emergency admin**: user `admin`, password from a generated secret OpsTend shows to
  administrators; always available.
- Portal sessions: signed, HTTP-only, `Secure` behind TLS, SameSite=Lax, CSRF protection
  on state-changing requests, login rate limiting.

### Portal pages

- Sign-in (LDAP form and/or "Sign in with …" for OIDC).
- Home: my campaigns (title, my role, where it runs, Join / Load), tables (n, license
  label, loaded campaign, connected people), "New campaign".
- Campaign settings (owner and game masters): title, members from the group with role,
  delete (owner only, with confirmation; the world folder moves to a trash folder kept
  30 days).
- Admin (emergency admin): all campaigns and tables, force unload, EULA acceptance,
  download status, logs.

### OpsTend adapter (sketch)

- One service `portal`, image `ghcr.io/grethel-labs/tabletop:<version>` by digest.
- Volumes `data` (`/data`, backup) and `cache` (`/data/cache`, no backup).
- Settings: `foundry_username` (secret), `foundry_password` (secret), `license_keys`
  (secret), `foundry_version`, `group` (default `tabletop`), `ldap_url`, `ldap_ca`
  (PEM), `ldap_bind_dn`, `ldap_bind_password` (secret), `ldap_user_base`,
  `ldap_group_base`, `oidc_issuer`, `oidc_client_id`, `oidc_client_secret` (secret),
  `public_url`, `admin_password` (secret, generated), `portal_key` (secret, generated).
- Port 8080 `exposure: lan`; later `public` with a host name through the public entry.
- Network: `egress: allowlist` with the Foundry download and package hosts (exact list
  from the spike); `lan: true` for FreeIPA and authentik.
- Resources: 4 CPUs, 8 GB, storage by setting; memory limits the number of tables
  (about 1 GB per table plus the portal) and the portal refuses more tables than fit.
- Tests: the portal's health endpoint. Actions: show status, reload the directory
  membership, unload all tables.
- `first_start.download_gb` for the Foundry release.

### VM and LXC

`bin/service` (the house CLI: `validate`, `plan`, `apply`, `status`, `health`, `backup`,
`restore`, `upgrade`, `destroy`) installs the same release on Debian: Node.js from a
pinned source, a `tabletop` system user, the portal under systemd with the same
environment from `/etc/tabletop/tabletop.env` (mode 0600), data under `/var/lib/tabletop`.
`scripts/build-lxc.sh` and `scripts/build-vm.sh` build a Proxmox LXC template and a VM
image (cloud-init) with the installer run inside; secrets are never baked in.

### Spike first (before building the rest)

With the owner's license, on one machine, prove or refute:

1. Foundry starts headless with a data path, `routePrefix` `play/1` and a world launched
   at start, behind the portal's proxy, WebSockets included.
2. Users written into a stopped world's `users` LevelDB are accepted by Foundry.
3. The server-side join with user id and password yields a session that works in the
   browser at `/play/1/`, and two tables' cookies do not collide after path rewriting.
4. Foundry reports the number of connected users (status endpoint or equivalent).
5. The host names the download and package installs need.

If any fails, stop and bring the alternative to the owner before going on.

### Testing

- Unit tests for rules (visibility, load rule, role mapping, user sync).
- Integration tests in CI with an OpenLDAP fixture (bind account, group) and a local
  OIDC provider fixture; Foundry itself cannot run in public CI (no license), so a fake
  Foundry process that implements the endpoints the portal uses stands in, and the real
  Foundry path is tried on a real machine and recorded in `docs/` as tried.
- Container started in CI under rootless Podman with the options OpsTend gives a
  container (read-only root file system, no capabilities), as `inference` does.
- Adapter validated against a copy of OpsTend's adapter schema.

## Decided after the builder check (owner)

- **Directory and identity are changed in the same effort**, as separate small changes in
  their own repositories, following their existing patterns:
  - `grethel-labs/directory`: a `tabletop` entitlement group, a sysaccount of its own
    for tabletop that sees only that group and its members (read-only), and LDAPS (636)
    opened from the tabletop host besides the identity host.
  - `grethel-labs/identity`: an authentik OIDC provider and application for tabletop
    with admission limited to the `tabletop` group, redirect URI on tabletop's name.
  - While FreeIPA has its current problems, these are tested with each repository's own
    test setup and recorded as not yet tried on the live fleet.

## Calls made after the builder check (Claude's, open to correction)

- **HTTPS from the start through OpsTend's web gateway** (the Caddy public entry),
  limited to the LAN and VPN address ranges until the owner opens it. This gives a fixed
  host name, a certificate, `Secure` cookies, a secure context for Foundry's audio and
  video, and a fixed OIDC redirect URI. The port stays `exposure: lan` for the gateway
  to reach it; the portal itself speaks plain HTTP behind it and trusts the gateway's
  forwarded headers only from the gateway.

- **Person key**: the directory user name (`uid`; OIDC `preferred_username`) identifies
  a person in both sign-ins and in every world. A rename in the directory is treated as
  a new person; acceptable for a group of friends.
- **Without LDAP (OIDC only)**: the member picker offers only people who signed in
  before; removal from the group takes effect at their next sign-in.
- **No automatic reload after a restart.** OpsTend stops the application for backups and
  runs updates and settings changes on a copy that has the same secrets and gives no sign
  that it is a copy. Reloading tables at start could make a copy use the same licenses as
  the live application. Tables therefore start empty; loading is one click. A "you are a
  copy" marker in OpsTend is a possible later improvement.
- **Members added during a session**: written at load. The spike also tries creating a
  user in a running world through Foundry's socket as a Gamemaster user; if that works,
  adding and blocking take effect at once, otherwise at the next load.
- **Assets per campaign**: uploads go to `campaigns/<id>/assets`, linked into the table
  as the only writable user-data folder. `shared/systems` and `shared/modules` are
  read-only for tables; only the emergency admin installs or updates them.
- **Versions pinned exactly**: `foundry_version` is a full build (e.g. `14.371`), dnd5e
  is pinned. Upgrades of Foundry, systems and modules are started only by the emergency
  admin, after a backup, and only when no table has connected people.
- **Modules in v1**: the emergency admin installs a module by its manifest URL; egress
  allows the Foundry hosts and GitHub release hosts.
- **Emergency admin password**: an entered secret, not generated (OpsTend reserves
  generated secrets for passwords programs use among themselves).
- **Unpacked Foundry** lives in a volume path (`/data/cache/foundry-<build>`), not on the
  read-only root file system; `/play/<n>/` is only reachable with a portal session of a
  campaign member of the loaded campaign or the emergency admin.

## Left to the builder

- Web framework, UI toolkit, LevelDB access details, process supervision details.
- Exact Foundry CLI flags and endpoints, from the spike.
- Exact egress host list, from the spike.
- Version pins for Node.js and dnd5e.
- File layout inside the repository, following the other Grethel Labs services.
