# Design: finishing tabletop and delivering it through OpsTend

Status: draft for approval. Date: 2026-12-19. It builds on the approved design
[superpowers/specs/2026-12-12-tabletop-design.md](superpowers/specs/2026-12-12-tabletop-design.md)
(the spec), the Foundry interface [foundry-contract.md](foundry-contract.md) and plan 2
([superpowers/plans/2026-12-12-portal.md](superpowers/plans/2026-12-12-portal.md)). Where
this document differs from the spec, it says so and why.

## Intent

The group signs in with the account it already has in the fleet, sees its campaigns,
loads one onto a table and joins with one click. "Done" means exactly that, on the real
fleet: tabletop installed by OpsTend from its public release, signing in through the
fleet's authentik and FreeIPA, running the owner's real Foundry license.

## What changed since the spec

The fleet grew two mechanisms the spec did not have, and the live fleet runs both:

- **OpsTend's `uses: directory` (scope `read`).** OpsTend makes each application its own
  read-only FreeIPA system account, hands it the LDAPS address, the bind DN and password,
  the base DN and FreeIPA's CA, and opens a network path to exactly port 636 of the
  Directory (OpsTend docs, interfaces, "The Directory").
- **identity's `client-key-add NAME [redirect URI ...]`.** The identity application
  (authentik with its glue, running under OpsTend) makes a confidential OpenID Connect
  client with an asymmetric signing key and shows its id, secret and issuer once.
- **The Directory panel** (`directory-panel` under OpsTend) adds groups and members.

So the spec's planned changes to `grethel-labs/directory` (a group, a sysaccount of its
own, a firewall rule) and `grethel-labs/identity` (a provider and application) are not
needed: the fleet's standard paths do the same. Nothing changes in those repositories.

## Goals

1. Finish the portal (plan 2, Tasks 6 to 15) with three additions:
   - read the Directory settings OpsTend gives (`OPSTEND_DIRECTORY_*`) as its LDAP
     settings;
   - check group membership for OpenID Connect sign-ins in the Directory, because
     identity's clients admit every person authentik knows;
   - build to plain JavaScript (`dist/`) and run that, not TypeScript through `tsx`.
2. Deliver it (plan 2b):
   - an OCI image `ghcr.io/grethel-labs/tabletop`;
   - an OpsTend adapter in `integration/opstend/`, found by OpsTend as a service of the
     `grethel-labs` organisation (public repository, topic `opstend-service`, release);
   - `bin/service` for Debian under systemd, and scripts that build a Proxmox LXC
     template and a VM image with it;
   - CI, releases by label (`release:*`), quality-guard, and the house documents.
3. Run it live: installed by OpsTend, published under a host name through OpsTend's
   public entry, limited to the LAN and VPN address ranges, with the owner's license.

## Non-goals

As in the spec: no Foundry files in any artifact, no Foundry fork, no game content, no
opening to the internet, no self-registration. Also: no changes to `directory`,
`identity` or `opstend`. If one turns out to be needed, it comes back to the owner first.

## Anti-goals

As in the spec (a Foundry password someone must know; a campaign visible to a
non-member; two processes on one key; a table taken from players; secrets in Git, logs,
images or job output; a way out of the container's seal). Plus: a person outside the
group signing in through OpenID Connect because authentik knows them.

## Constraints

- OpsTend finds the adapter only in a release of the public repository, as
  `integration/opstend/*.yaml` at the release tag or a release file `opstend-*.yaml`.
  A found adapter runs in sandboxes until its checks pass and an administrator (the
  owner) approves it.
- Adapter limits: at most 4 CPUs, 8 GB, 200 GB for the application; settings, secrets,
  volumes and service names stay stable across versions.
- `uses: directory` with `read`: the account reads what FreeIPA lets every signed-in
  account read: of people `uid`, `cn`, `mail`, `ipaUniqueID`, `memberOf`; of groups
  their names and `member`. Needs FreeIPA 4.13 or later and the node feature
  `directory-uses`.
- identity's clients: confidential, authorization code, scopes `openid`, `profile`,
  `email`; `preferred_username` is the FreeIPA `uid`; no `groups` claim; no admission
  per client.
- The Foundry release and license rules from the contract (Unix socket per table, one
  key per table, owner accepts the EULA, nothing of Foundry in the image).
- Tests run against the fake Foundry in CI; the real Foundry only in the test container
  and in the live installation.

## Approaches considered

- **A. The fleet's paths (chosen).** `uses: directory` for LDAP; an identity client made
  by the owner with one action; the group made in the Directory panel. No change in
  other repositories; the same paths identity itself and other applications use. Cost:
  the Directory account sees every person's `uid`, `cn`, `mail` and groups, not only the
  members of `tabletop` (see Decisions).
- **B. As the spec planned.** A dedicated sysaccount in `directory` that sees only the
  group, a firewall rule for the tabletop host, an authentik application with admission
  for the group in `identity`. Narrower, but needs new code in two repositories that
  others are changing right now, and it works around what OpsTend already does.
- **C. Sign-in only at OpsTend's entry** (`forward_auth` guard for the name, the portal
  trusts `X-Authentik-Username`). Least code, but ties the portal to OpsTend's entry
  and leaves VM and LXC without a sign-in. Kept only as an optional second layer
  (sign-in required on the published name), not as the portal's sign-in.

## Decisions (mine, open to correction)

1. **Wider read account accepted.** The portal reads only its group and its members; it
   could read more. Narrowing it means approach B for the Directory part and can follow
   later without changing the portal (its LDAP settings stay the same).
2. **Group `tabletop`**, made by the owner in the Directory panel ("Add a group"), its
   members added there. Members of `tabletop` must also be able to sign in to authentik
   (in practice: members of `directory-web`, which authentik syncs).
3. **OpenID Connect admission:** with LDAP configured (always under OpsTend), an OIDC
   sign-in is admitted only if `preferred_username` is a member of the group in the
   Directory at that moment. Without LDAP (VM or LXC with OIDC only) the token's
   `groups` claim must contain the group; a provider that sends none admits nobody, and
   the portal says so at start.
4. **Run compiled.** `npm run build` writes `dist/`; production runs `node dist/main.js`.
   `tsx` stays a development tool.
5. **HTTPS through OpsTend's entry** under a host name, limited to address ranges (LAN,
   VPN), optionally with sign-in required on the name. The portal speaks plain HTTP on
   8080 behind it and trusts forwarded headers only from `TABLETOP_TRUSTED_PROXIES`.
6. **Live order:** release 0.1.0, OpsTend finds it, sandbox, owner approves, owner
   installs with the license keys and Foundry account, owner makes the group and the
   identity client, then the end-to-end trial.

## Interfaces

Amended on 2026-12-19 by the coordinator after delivery's plan (answers Q1–Q5): the
sandbox start and the control command (I1), `public_url` and `ldap_ca` (I2), the port,
the issuer host and the actions (I5), and releases published as normal releases from
0.1.0 on, because OpsTend's discovery reads only GitHub's latest release, never a
pre-release.

The fixed contract between the portal (sub-chat A), delivery (sub-chat B) and the fleet.

### I1. Portal process (A provides, B uses)

| Item | Value |
| --- | --- |
| Runtime | Node.js 24.24.0 (`.nvmrc`), Linux amd64 and arm64 |
| Build | `npm ci && npm run build` → `dist/` (plain ES modules); `npm prune --omit=dev` afterwards leaves what `dist/` needs |
| Start | `node dist/main.js` (no arguments), working directory the repository root |
| Port | `TABLETOP_PORT`, default `8080`, plain HTTP, all addresses |
| Health | `GET /healthz` → `200` `{"ok":true}` without a session, once the server listens |
| Data | `TABLETOP_DATA_DIR` default `/data` (backup); `TABLETOP_CACHE_DIR` default `/data/cache` (no backup); nothing else written |
| User | runs as any non-root UID; needs no capabilities; root file system may be read-only; `/tmp` writable (tmpfs) |
| Stop | `SIGTERM` → unloads every table, exits `0` within 30 s; `SIGKILL` after that is safe (tables start empty, stale state is cleaned at start) |
| Logs | stdout and stderr, one line per event, never a secret value |
| Exit codes | `0` stopped; `2` invalid configuration (message names the setting, never its value): malformed values only; `1` anything else |
| Sandbox start | starts and answers `/healthz` in OpsTend's sandbox: random 48-hex values for every secret, no `public_url`, no Directory, no OIDC, no internet. A failed download, an unusable license key or a missing sign-in method is a state on the admin page and in `status`, never exit `2` |
| Control | `node dist/ctl.js status\|unload-all` prints `{"format":1,"data":…}` (OpsTend's panel envelope); it talks to the running portal over the Unix socket `<TABLETOP_DATA_DIR>/portal/ctl.sock` (mode 0600, owner the portal's UID). Used by the adapter's actions, which run in a one-off container beside the service |

### I2. Settings (A reads, B maps in the adapter and in `/etc/tabletop/tabletop.env`)

Every setting is the environment variable `TABLETOP_<NAME>` (upper case). `secret` means
an OpsTend secret setting; `generated` means OpsTend makes it.

| Name | Kind | Default | Notes |
| --- | --- | --- | --- |
| `license_keys` | secret | – | comma-separated; one table per key |
| `foundry_username`, `foundry_password` | secret | – | foundryvtt.com account for the release download |
| `foundry_version` | string | `14.371` | full build |
| `admin_password` | secret, generated | – | emergency admin `admin`, at least 16 characters if typed; OpsTend makes it when left empty ([design-admins.md](design-admins.md)) |
| `portal_key` | secret, generated | – | at least 16 characters; root of sessions and derived passwords |
| `public_url` | string | – | e.g. `https://tabletop.example.org`; required only when OIDC is configured |
| `group` | string | `tabletop` | the Directory group |
| `admin_groups` | string | `opstend-admins` | Directory groups, comma-separated, whose direct members are admins; empty: only the emergency admin ([design-admins.md](design-admins.md)) |
| `trusted_proxies` | string | – | CIDRs of the entry, comma-separated |
| `oidc_issuer`, `oidc_client_id`, `oidc_client_secret` | string, string, secret | – | from identity's `client-key-add` |
| `ldap_url`, `ldap_bind_dn`, `ldap_bind_password`, `ldap_user_base`, `ldap_group_base`, `ldap_ca` | | – | for VM and LXC; under OpsTend unset. `ldap_ca` is PEM text or a path to a PEM file |
| `membership_refresh_minutes` | number | `15` | |
| `port`, `data_dir`, `cache_dir` | | `8080`, `/data`, `/data/cache` | |

Under OpsTend the LDAP settings come from `uses: directory` instead. The portal maps:

| OpsTend gives | Portal uses as |
| --- | --- |
| `OPSTEND_DIRECTORY_URL` (`ldaps://<host>:636`) | `ldap_url` |
| `OPSTEND_DIRECTORY_BIND_DN` | `ldap_bind_dn` |
| `OPSTEND_DIRECTORY_TOKEN` | `ldap_bind_password` |
| `OPSTEND_DIRECTORY_CA_FILE` (path, PEM) | `ldap_ca` (file content) |
| `OPSTEND_DIRECTORY_BASE_DN` | `ldap_user_base` = `cn=users,cn=accounts,<base>`, `ldap_group_base` = `cn=groups,cn=accounts,<base>` |

An explicit `TABLETOP_LDAP_*` wins over `OPSTEND_DIRECTORY_*`. Mixing both for one
connection is a configuration error.

### I3. Directory (the fleet provides, A uses)

- LDAPS only, certificate checked against the given CA, never switched off.
- People: `uid=<uid>,cn=users,cn=accounts,<base>`, attributes `uid`, `cn`, `mail`,
  `memberOf`. Group: `cn=<group>,cn=groups,cn=accounts,<base>`, attribute `member`
  (direct members; nested groups are not followed).
- Sign-in: search the person by `uid` with the bind account, bind as the person, then
  check `member` of the group. A locked person cannot bind.
- The person key in the portal and in every world is `uid`.

### I4. OpenID Connect (the fleet provides, A uses)

- Made by the owner: identity's action `client-key-add tabletop <public_url>/signin/oidc/callback`.
  It prints `client_id`, `client_secret` and `issuer` once; the owner enters them as the
  three `oidc_*` settings.
- Issuer `https://<login host>/application/o/opstend-client-tabletop/` (identity names the
  application after the client); discovery at `<issuer>.well-known/openid-configuration`.
- Authorization code with PKCE `S256`, state and nonce; scopes `openid profile email`;
  ID token signature asymmetric only (`RS256` or `ES256`).
- `preferred_username` is the person key (`uid`); admission per Decision 3.
- Callback path `/signin/oidc/callback` is fixed.

### I5. OpsTend adapter (B provides; names stable from the first release)

- Adapter id `tabletop`, one service `portal`, image
  `ghcr.io/grethel-labs/tabletop:<version>@sha256:<digest>`.
- Volumes `data` at `/data` (backup) and `cache` at `/data/cache` (no backup).
- Port `8080`, `exposure: lan`. OpsTend refuses `exposure: public` and `lan: true` in an
  adapter found from a GitHub source; the owner publishes the port under a host name with
  Settings → Public access (address ranges, optional sign-in).
- `uses: [{slot: directory, scope: read}]`.
- Settings as in I2 (same names), `read_only: true`, health `GET /healthz`.
  `admin_password` is generated and `admin_groups` defaults to `opstend-admins`; any admin
  accepts the license agreement ([design-admins.md](design-admins.md), from 0.2.0).
- Network `egress: allowlist` with the hosts in foundry-contract.md, Egress: run time
  `api.foundryvtt.com`, download `foundryvtt.com`, `r2.foundryvtt.com`, packages
  `github.com`, `raw.githubusercontent.com`, `release-assets.githubusercontent.com`,
  `objects.githubusercontent.com`. The identity issuer's host differs per fleet and cannot
  be in a public adapter: the owner adds it to the allowed hosts at installation. If that
  name resolves to a private address, or the entry runs on the same host, the outbound
  proxy cannot reach it (B checks the live fleet's DNS).
- Memory: about 1 GB per table plus 512 MB; the portal refuses tables that do not fit.
- At least one test (`/healthz`); actions: show status, unload all tables (through
  `dist/ctl.js`, I1; until it exists the adapter has the health test only).

### I6. Host installer (B provides)

`bin/service validate|plan|apply|status|health|backup|restore|upgrade|destroy --config
PATH --format human|json`, as in the other Grethel Labs services. Debian 13, a
`tabletop` system user, `/opt/tabletop/<version>`, data `/var/lib/tabletop`, settings
`/etc/tabletop/tabletop.env` (0600, root), unit `tabletop.service` with
`KillMode=control-group` (Foundry children go with it). The LXC and VM builds run the
installer inside and bake no secret.

### I7. Repository ownership (who edits what)

| Owner | Files |
| --- | --- |
| A, portal | `src/`, `test/`, `scripts/try-release.ts`, `package.json`, `package-lock.json`, `tsconfig*.json`, `.nvmrc`, `.gitignore`, `docs/foundry-contract.md`, `docs/tried.md`, `docs/spike-findings.md`, `spike/` |
| B, delivery | `container/`, `integration/`, `bin/`, `scripts/` (except `try-release.ts`), `.github/`, `service.yaml`, `README.md`, `AGENTS.md`, `SECURITY.md`, `CHANGELOG.md`, `CONTRIBUTING.md`, `LICENSE`, `.quality-guard.yaml`, `docs/` (except A's files) |

A change to a file of the other side is asked for, not made. A change to an interface
above goes to the coordinator, who tells both sides.

## Live test (end state)

On the real fleet, recorded in `docs/tried.md` with date and versions:

1. OpsTend finds release 0.1.0, the sandbox passes, the owner approves, the owner
   installs it with the license key(s) and the Foundry account.
2. The portal downloads Foundry 14.371 and dnd5e, the admin accepts the EULA, the table's
   license is signed.
3. A member of `tabletop` signs in with OIDC and, separately, with LDAP; a person not
   in the group is refused both ways; the emergency admin signs in.
4. The member creates a campaign, adds a second member, loads it, joins; the second
   member joins from another browser; Foundry shows both.
5. The second member is taken out of `tabletop` in the Directory panel; within one
   refresh they are blocked in the running world.
6. A load onto the busy table by another member is refused; the admin force-unloads.
7. The name answers only from the allowed address ranges.
8. `bin/service` installs the same release in a fresh Debian LXC and passes `health`.

## Left to the sub-chats

Plans (writing-plans), file layout inside their areas, library choices, the CI matrix,
the release workflow (following `inference` and `identity`), how the LXC and VM images
are built.
