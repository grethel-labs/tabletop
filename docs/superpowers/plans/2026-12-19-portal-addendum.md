# Portal Addendum Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bring plan 2 (`2026-12-12-portal.md`) in line with the approved delivery design: Directory settings from OpsTend, OIDC admission checked in the Directory, a compiled `dist/` with the process contract I1, and the Foundry part of the live trial.

**Architecture:** Unchanged from plan 2. This addendum changes Tasks 9, 10, 11, 13, 14 and 15 of plan 2 where the design differs, and adds Tasks A1–A3. Tasks of plan 2 not named here stay as written.

**Tech Stack:** as plan 2, plus `tsc` (TypeScript 7) for the build with `rewriteRelativeImportExtensions`. `tsx` stays for tests and development only.

**Spec:** `docs/design-delivery.md` (binding; Interfaces I1–I4 and I7), then `docs/superpowers/specs/2026-12-12-tabletop-design.md`, `docs/foundry-contract.md`, plan 2.

## Global Constraints

Plan 2's global constraints and the ledger's rulings R1–R17 hold. Added by the design:

- Start: `npm ci && npm run build` → `dist/` (plain ES modules), then `node dist/main.js` with no arguments; `npm prune --omit=dev` must leave everything `dist/` needs.
- `GET /healthz` → `200` `{"ok":true}` without a session, once the server listens.
- Exit codes: `0` stopped; `2` invalid configuration (message names the setting, never its value); `1` anything else.
- `SIGTERM` → unload every table, exit `0` within 30 s.
- Writes only under `TABLETOP_DATA_DIR` (default `/data`), `TABLETOP_CACHE_DIR` (default `/data/cache`) and `/tmp`. Runs as any non-root UID.
- LDAPS only, certificate checked against the given CA, never switched off. Group membership is the group entry's `member` (direct members; nested groups not followed).
- FreeIPA layout: people `uid=<uid>,cn=users,cn=accounts,<base>`; groups `cn=<group>,cn=groups,cn=accounts,<base>`.
- OIDC callback path `/signin/oidc/callback`; PKCE `S256`, state, nonce; scopes `openid profile email`; ID token `RS256` or `ES256` only; person key `preferred_username`.
- File ownership (design I7): A edits only `src/`, `test/`, `package*.json`, `tsconfig*.json`, `.nvmrc`, `.gitignore`, `scripts/try-release.ts`, `docs/foundry-contract.md`, `docs/tried.md`, `docs/spike-findings.md`, `spike/`, and its plans under `docs/superpowers/plans/`.

## Review Focus

1. **OIDC person not in the group.** authentik admits everyone it knows; with LDAP configured, someone not in `tabletop` signs in with OIDC. Expect refusal. Pinned in Task 10 (changed).
2. **Directory down during an OIDC sign-in.** Expect refusal with "directory unavailable", never admission. Pinned in Task 10 (changed).
3. **Both setting sets present.** `TABLETOP_LDAP_URL` and `OPSTEND_DIRECTORY_URL` both set. Expect exit `2` naming both, not a silent pick. Pinned in Task A1.
4. **SIGTERM with a table running.** Expect the Foundry child gone and exit `0` within 30 s, also when Foundry ignores SIGTERM. Pinned in Task A3.
5. **Production install without dev dependencies.** `npm prune --omit=dev`, then `node dist/main.js`. Expect it to start: no import of `tsx`, `typescript` or test files. Pinned in Task A3.

## Contract changes after approval (coordinator, 2026-12-19; B amends design I1/I2/I5)

- **C1 Sandbox start (I1).** OpsTend's sandbox runs the image with random 48-hex `license_keys`, Foundry account and `admin_password`, no `public_url`, no `OPSTEND_DIRECTORY_*`, no OIDC and no internet. The portal starts and answers `/healthz` 200 anyway. Release download, license signing and "no sign-in method besides the admin" are states (admin page and `ctl status`), never exit 2. `public_url` is required only when OIDC is configured. Exit 2 stays for malformed values: bad port or number, `ldap://` URL, both LDAP sets, unreadable or missing CA, secrets under 16 characters, an incomplete LDAP or OIDC set. Owned by Tasks A1 (config) and A3/14 (main runs release, dnd5e and license steps after the server listens, in the background, recording their state).
- **C2 Control command (I1/I5).** `node dist/ctl.js status|unload-all` prints `{"format":1,"data":…}`; on error `{"format":1,"error":"…"}` and exit 1. It talks to the running portal over the Unix socket `<TABLETOP_DATA_DIR>/portal/ctl.sock` (mode 0600, created by main, removed on stop). `status` data: `{tables: [{n, campaign: string|null, state, license}], release: {state, …}}`; `unload-all` runs `TableManager.unloadAll()` with the audit actor `ctl`. Owned by Task A3. OpsTend runs it as `/usr/local/bin/node /app/dist/ctl.js <cmd>` in a one-off container sharing the service's volumes and UID (1000), so `ctl.js` does not depend on the working directory: it reads `TABLETOP_DATA_DIR` (default `/data`) and connects to `<data>/portal/ctl.sock`. A missing or refusing socket gives `{"format":1,"error":"the portal is not running"}` and exit 1.
- **C3 Memory.** The adapter's memory limit is 2560 MB (portal plus two tables); Task 13's `maxTables()` with that limit and 3 keys is 2.

## Changes to plan 2's tasks

### Task 6 (fix round, in progress)

Finish the cut-off fix round 1 in the working tree: `TableOptions {readyMs, stopMs, statusMs}`; tests with stub releases for `status()` rejecting, the start timeout and SIGKILL after `stopMs`; only folders whose manifest id equals the folder name are copied; a failed copy leaves no temp folder (chmod before rm); copies through `fs/promises`. Then re-review and commit `portal: table timeouts, package ids and an asynchronous copy`.

### Task 9: LDAP sign-in (changed)

- The fixture moves out of `scripts/` (B's, design I7): `test/fixtures/ldap/slapd.ts` exports `startLdap(): Promise<{url, ca, bindDn, bindPassword, userBase, groupBase, stop()}>`. It runs `slapd` (found at `/usr/sbin/slapd`) on `127.0.0.1:<free port>` with `ldaps://`, a CA and server certificate made with `openssl` in a temp folder, and `test/fixtures/ldap/seed.ldif`. No container (replaces R8).
- Seed in the FreeIPA layout with base `dc=example,dc=test`: people `alice`, `bob`, `carol`, `dave` under `cn=users,cn=accounts`; group `cn=tabletop,cn=groups,cn=accounts` with `member` alice and bob; group `cn=other,...` with carol; a bind account `uid=tabletop-reader,cn=sysaccounts,cn=etc` that may read people and groups. `dave` is locked (`pwdAccountLockedTime` with ppolicy, or no `userPassword`) and cannot bind.
- `test/ldap.test.ts` runs when `slapd` exists; without it the tests skip with a note, and with `TABLETOP_TEST_LDAP=1` a missing `slapd` fails the run. CI needs `slapd` and `TABLETOP_TEST_LDAP=1` (asked of B).
- Add `ldapIsMember(cfg.ldap, group, uid): Promise<boolean>` (reads the group's `member` and compares the person's DN; throws `LdapUnavailable` when the directory cannot be reached). Used by Task 10.
- Added tests: `ldapIsMember` true for bob, false for carol, false for an unknown uid; dave (locked) gets null from `ldapSignIn`; an `ldap://` URL is refused by `loadConfig` (Task A1), and a server certificate not signed by the given CA gives `LdapUnavailable`, not a sign-in.

### Task 10: OIDC sign-in (changed by Decision 3)

- `oidcStart(cfg.oidc, redirectUri)` as in plan 2; `redirectUri` is always `<publicUrl>/signin/oidc/callback`; scopes `openid profile email`.
- `oidcFinish(cfg.oidc, callbackUrl, saved): Promise<OidcClaims>` with `OidcClaims = {uid: string, name: string, groups?: string[]}` checks code, state, nonce, PKCE and the signature (`RS256`/`ES256` only) and throws `OidcRefused` on any failure. It no longer decides admission.
- New `admitOidc(cfg, claims): Promise<Person | null>` in `src/auth/oidc.ts`:
  - With `cfg.ldap`: admitted only if `ldapIsMember(cfg.ldap, cfg.group, claims.uid)` is true at that moment. `LdapUnavailable` propagates; the web layer shows "The directory cannot be reached; try again later." and signs nobody in.
  - Without `cfg.ldap`: admitted only if `claims.groups` contains `cfg.group`. No `groups` claim admits nobody.
- New `oidcWarnings(cfg): string[]`: without LDAP, one line saying that a provider without a `groups` claim admits nobody. `main` logs it at start.
- Tests (fixture accounts `alice` groups `["tabletop"]`, `dave` groups `[]`, `erin` without a `groups` claim):
  - `oidcFinish` gives alice's claims; a wrong state, an `HS256` token and a wrong nonce throw `OidcRefused`; `oidcStart` urls carry `code_challenge_method=S256` and `scope=openid+profile+email`.
  - Without LDAP: alice admitted; dave and erin refused; `oidcWarnings` has one line.
  - With LDAP (stub `ldapIsMember`): carol refused although her token carries `groups: ["tabletop"]`; bob admitted although his token has no `groups`; a throwing directory propagates `LdapUnavailable`.

### Task 11: Web layer (changed)

- `GET /signin/oidc/callback` calls `oidcFinish` then `admitOidc`; on `LdapUnavailable` it answers 503 with the message above. An admitted person is recorded in `people.json`.
- The member picker: with LDAP, current members from `ldapMembers`; without LDAP, people in `people.json` (as plan 2).
- Added test: an OIDC callback with a stub `admitOidc` returning null gives the sign-in page with "not a member", and no session cookie.

### Task 13: Membership (unchanged in code)

Added test (C3): with a fake `memory.max` of 2560 MiB, `maxTables()` is 2 with 3 keys.

People who signed in with OIDC have the same `uid` as in the Directory, so the LDAP refresh covers them. Added test: a campaign member who only ever signed in with OIDC and left the group is set to `"removed"` by the next refresh.

### Task 14: Admin page and main (changed by Task A3)

`src/main.ts` follows Task A3's process contract. Its test runs the built `dist/main.js`, not `tsx`.

### Task 15: Trial on the real Foundry (A's part only)

The house documents (`README.md`, `AGENTS.md`, `SECURITY.md`, `CHANGELOG.md`, `service.yaml`, `docs/architecture.md`, `docs/interfaces.md`) are B's. A does Steps 1–3 and 5 and writes only `docs/tried.md`. Changed details:

- Run `node dist/main.js` in LXC 9601 with `TABLETOP_DATA_DIR=/srv/tabletop/.local` (table 1 there is licensed and signed, so the license flow sends no key) and the LDAP fixture from Task 9 inside the LXC.
- The release: if the owner wants the download tried, the owner enters `TABLETOP_FOUNDRY_USERNAME`/`_PASSWORD` in the LXC's env file (0600) and the portal downloads 14.371 into the cache (R13). Otherwise the cache is seeded from the unpacked `/srv/foundry/14.371` inside the LXC, and the download stays untested.
- `TABLETOP_LICENSE_KEYS`: the owner enters the key in the env file. The agent never reads, prints or copies it or `Config/license.json`.
- Trial steps, each recorded with date and versions: the admin page shows table 1 signed; alice signs in (LDAP), creates a campaign, adds bob, loads it, joins; bob joins from a second browser and Foundry shows both users; carol is refused; bob tries to load another campaign onto the busy table and is refused; bob is taken out of the fixture's group and the next refresh blocks him in the running world; the admin force-unloads.
- `docs/tried.md` lists what is only unit-tested: OIDC (fixture provider only), FreeIPA and authentik, `OPSTEND_DIRECTORY_*` against a real OpsTend, the download if not tried, the image, adapter and installer (B).

## New tasks

### Task A1: Directory settings from OpsTend

**Files:**
- Modify: `src/config.ts`
- Test: `test/config.test.ts`

**Interfaces:**
- Consumes: `loadConfig(env)`, `LdapConfig {url, ca, bindDn, bindPassword, userBase, groupBase}`.
- Produces: `loadConfig(env, readFile = fs.readFileSync)`. `LdapConfig.ca` is always PEM text. `Config.ldapSource: "tabletop" | "opstend" | undefined`.

Rules:
- `OPSTEND_DIRECTORY_URL` → `url`; `_BIND_DN` → `bindDn`; `_TOKEN` → `bindPassword`; `_CA_FILE` (path) → `ca` = file content; `_BASE_DN` → `userBase = cn=users,cn=accounts,<base>`, `groupBase = cn=groups,cn=accounts,<base>`.
- Any `TABLETOP_LDAP_*` set → the `TABLETOP_LDAP_*` set is used and must be complete. If any `OPSTEND_DIRECTORY_*` is also set: `ConfigError` "ldap_* and OPSTEND_DIRECTORY_* are both set; use one".
- `TABLETOP_LDAP_CA` is PEM text when it starts with `-----BEGIN`, else a path to a PEM file.
- With LDAP: `url` must start with `ldaps://`; `ca` must be present and contain `-----BEGIN CERTIFICATE-----`; an unreadable CA file is a `ConfigError` naming the setting.
- No sign-in method besides the admin is not an error (C1): `Config.signIn` lists `"ldap"`/`"oidc"` (maybe empty); Task 14's admin page and `ctl status` show it.
- `public_url` is required only when OIDC is configured (C1); otherwise it defaults as now.
- Also folds in Task 1's deferred minor: a bad integer joins the problem list instead of throwing alone.

- [ ] **Step 1: Write the failing tests** in `test/config.test.ts`:
  - The five `OPSTEND_DIRECTORY_*` give `ldap` with `userBase` `cn=users,cn=accounts,dc=example,dc=test`, `groupBase` `cn=groups,cn=accounts,dc=example,dc=test`, `ca` the file content, `ldapSource` `"opstend"`.
  - `TABLETOP_LDAP_URL` with `OPSTEND_DIRECTORY_URL` throws `ConfigError` matching `/both set/`, and the message holds neither URL.
  - An `ldap://` URL throws naming `ldap_url`; a missing CA file throws naming `OPSTEND_DIRECTORY_CA_FILE`, and the message does not hold the value of `OPSTEND_DIRECTORY_TOKEN`.
  - `TABLETOP_LDAP_CA` as a path reads the file; as PEM text is used as is.
  - The sandbox env (C1: `license_keys` two random 48-hex values, `admin_password` and `portal_key` 48 hex, Foundry account set, nothing else) loads without error, with `signIn` `[]`.
  - OIDC set without `public_url` throws naming `public_url`.
  - `TABLETOP_PORT=x` and a missing `admin_password` together give one `ConfigError` naming both.
- [ ] **Step 2: Run** `run-lxc.sh "npm test -- test/config.test.ts"`. Expected: FAIL.
- [ ] **Step 3: Implement** in `src/config.ts`.
- [ ] **Step 4: Run** the same. Expected: PASS. Full suite and `npm run check` clean.
- [ ] **Step 5: Commit** `portal: read the Directory settings OpsTend gives`.

### Task A2: (folded into Task 10)

Decision 3 is implemented by Task 10 as changed above; no separate task.

### Task A3: Build and the process contract (I1)

**Files:**
- Create: `tsconfig.build.json`, `src/ctl.ts`, `src/control.ts` (the socket server main starts)
- Modify: `package.json`, `.gitignore` (`dist/`), `src/main.ts` (from Task 14)
- Test: `test/main.test.ts` (extends Task 14's), `test/ctl.test.ts`

**Interfaces:**
- Consumes: Task 14's `main`, Task 13's `TableManager.unloadAll(): Promise<void>` (add it there: stops every table in parallel, by the admin, with an audit line).
- Produces: scripts `build` (`tsc -p tsconfig.build.json`), `start` (`node dist/main.js`), `dev` (`tsx src/main.ts`), `test`, `check`. `dist/main.js` and the rest of `src/` compiled, no tests.

`tsconfig.build.json` extends `tsconfig.json` with `noEmit: false`, `outDir: dist`, `rootDir: src`, `include: ["src"]`, `rewriteRelativeImportExtensions: true`, `sourceMap: false`.

`main` behaviour:
- `ConfigError` → one line `tabletop: invalid configuration: <message>` on stderr, exit `2`.
- Any other startup error → one line on stderr, exit `1`.
- `SIGTERM`/`SIGINT` → close the server, `unloadAll()`, exit `0`. A guard timer at 28 s exits `1` if unloading hangs. A second signal is ignored while stopping.
- Logs `listening on :<port>` once `/healthz` answers; `oidcWarnings(cfg)` at start.
- Listens first, then runs `ensureRelease`, `installDnd5e` and the license flow in the background (C1); a failure is kept as that step's state for the admin page and `ctl status`, logged once, and does not stop the process.
- Opens the control socket (C2) after the HTTP server, removes it on stop; a stale `ctl.sock` from a crash is removed at start.

- [ ] **Step 1: Write the failing tests** in `test/main.test.ts` (each runs `npm run build` once in a `before`):
  - `dist/` holds `main.js` and no `*.test.js`; no file under `dist/` imports `tsx`, `typescript` or `../test/`.
  - `node dist/main.js` with fixture settings (fake release, fake site, no LDAP, OIDC issuer set) answers `GET /healthz` with 200 `{"ok":true}` and no `set-cookie`.
  - Without `TABLETOP_ADMIN_PASSWORD`: exit code 2, stderr names `admin_password`. With `TABLETOP_PORTAL_KEY` set to a 20-character marker and the admin password missing, stderr does not contain the marker.
  - With table 1 loaded on a stub release that ignores SIGTERM (Task 6's `stubborn`): `SIGTERM` → exit 0 within 30 s, the stub's pid gone.
  - Sandbox start (C1): random 48-hex keys and admin password, no `public_url`, no LDAP/OIDC, fake site unreachable → `/healthz` 200, the process still runs after 5 s, and `ctl status` shows the release state as failed.
  - `ctl.test.ts` (runs `ctl.js` from another working directory, e.g. `/`): `node dist/ctl.js status` against a running main prints `{"format":1,"data":{...}}` with table 1 `campaign: null`; `unload-all` with table 1 loaded on the fake stops it and writes an audit line with `ctl`; with no portal running it prints exactly `{"format":1,"error":"the portal is not running"}` and exits 1; `ctl.sock` has mode 0600 and is gone after SIGTERM; an unknown command exits 1.
  - Data dir and cache dir under a temp root; after start and stop, nothing was written outside them (compare a snapshot of the temp root's siblings and `cwd`).
- [ ] **Step 2: Run** `run-lxc.sh "npm test -- test/main.test.ts"`. Expected: FAIL.
- [ ] **Step 3: Implement.** `Table`'s `stopMs` stays 15 s, so a parallel `unloadAll` fits in 30 s.
- [ ] **Step 4: Run** the test, then in the LXC: `rm -rf /tmp/prod && cp -r . /tmp/prod && cd /tmp/prod && npm ci && npm run build && npm prune --omit=dev && TABLETOP_... node dist/main.js` answers `/healthz`. Expected: PASS and 200.
- [ ] **Step 5: Commit** `portal: build to dist and keep the process contract`.

## Order and pull requests

1. PR "portal: tables" — Task 6 fix round, Tasks 7, 8, this addendum.
2. PR "portal: sign-in" — Tasks A1, 9, 10.
3. PR "portal: pages and proxy" — Tasks 11, 12.
4. PR "portal: loading, admin and main" — Tasks 13, 14, A3.
5. PR "docs: tried on the real Foundry" — Task 15 (A's part).

Each PR into `main`, label `release:none`, merged only after B's CI ran green on it.

## Needs from others

- **B · Delivery:** CI installs `slapd` and `openssl` and sets `TABLETOP_TEST_LDAP=1` for `npm test`; CI also runs `npm run build`. I2 note for the env file and adapter: `TABLETOP_LDAP_CA` may be PEM text or a path.
- **Owner (through the coordinator), before Task 15:** the license key in the LXC's env file; whether to try the release download with the Foundry account (then also the account in that file).
