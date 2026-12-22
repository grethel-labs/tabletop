# Tried

What was tried against the real Foundry, and what was found.

## Table process and the setup gate

Tried on 2026-12-12 against Foundry 14.371 in the test container, with `Table` from
`src/foundry/table.ts` on the licensed table 1.

- `Table.start()` wrote `options.json` (with `passwordSalt`) and `Config/admin.txt`
  before Foundry's first start in that run, and started Foundry with `--noupnp
  --noipdiscovery`. Foundry took the admin password from `admin.txt`; `options.json`'s
  `adminPassword` was not needed.
- Setup was closed:
  - `GET /play/1/setup`: 302 to `/play/1/auth`.
  - `POST /play/1/auth` with a wrong password: 401, no redirect.
  - `POST /play/1/setup` (`action=adminPassword`) with a wrong password, or none: 401,
    "You lack server administrator permission to submit this request."
- With the derived password (`adminPassword(portalKey, 1)`):
  - `POST /play/1/auth`: 302 to `/play/1/setup`, with a session cookie that then opened
    `GET /play/1/setup` (200).
  - `POST /play/1/setup` (`action=adminPassword`): 200, `{"result":true}`.
- The contract tests (`test/contract/foundry.contract.test.ts`) passed against the real
  Foundry, with the new check that `admin.txt` closes setup.
- Foundry colours the level in its log lines even when not on a terminal. `Table.log()`
  strips the colour codes.

## A world on a read-only dnd5e

Tried on 2026-12-12 against Foundry 14.371 in the test container. dnd5e 6.1.2 was copied
to a scratch folder, its folders set to 0555 and its files to 0444, and `Data/systems/dnd5e`
of table 1 linked to the copy. A new world was loaded with `Table.start(<id>)`. A
Gamemaster then joined and asked for the index of two Item compendiums over the socket.

- As root, the modes do not apply: the world loaded, all 23 dnd5e compendiums connected,
  and the index requests worked. Foundry wrote into the "read-only" packs (LevelDB
  `LOCK`, `LOG`, `MANIFEST-*`, `*.log`, `CURRENT`).
- Without root's permission override (`setpriv` dropping `cap_dac_override` and
  `cap_dac_read_search`, as for a user that is not root), the world still loaded
  (`active: true`), but every dnd5e compendium failed: "Failed to connect to database",
  then the repair failed with "Permission denied" on `packs/<name>/000001.dbtmp`. The index
  requests failed with "Cannot read properties of undefined (reading 'semaphore')". The
  compendiums are unusable.
- While the world ran, a second process could not open one of the same packs: "IO error:
  lock .../packs/items/LOCK: Resource temporarily unavailable". Foundry holds a lock on
  every system pack while a world runs.

So Foundry needs the system's `packs/` folders writable, and each running table needs
packs no other running table has open. One shared dnd5e folder linked into two running
tables would leave the second without compendiums. Two tables at once were not tried
(only one license is available for tries); the lock was shown with a second process
opening one pack.

Since then each table runs its own writable copy of every shared system and module
(`Table.start` copies them into `Data/systems` and `Data/modules`; `shared/` stays read-only).
Tried on 2026-12-12 against Foundry 14.371 in the test container, without root's permission
override and with the read-only dnd5e copy as `shared/systems`: the world loaded, all 23
dnd5e compendiums connected with no errors in the log, the index requests worked (885 and 23
entries), and nothing was written into the read-only source.

## Contract tests against the real Foundry

Run on 2026-12-20 in the test container against Foundry 14.371, with the licensed table 1
as the data path (`TABLETOP_TEST_FOUNDRY=/srv/foundry/14.371`,
`TABLETOP_TEST_TABLE_DIR=/srv/tabletop/.local/tables/1`, dnd5e 6.1.2 as the system):
15 passed, 2 skipped. The two skipped are the license and EULA flow, which runs only against
the fake, because a real key cannot be applied again. The SHA-256 of table 1's
`Config/license.json` was the same before and after; no Foundry process was left.

A later contract test, run on 2026-12-20 against the same Foundry and table: after a join,
neither the game page nor the game socket set a new `session` cookie, and the join's session
still opened the game after the socket connected. The proxy forwards only that session for
that person, so this is what keeps players in the game.

## The portal end to end

Tried on 2026-12-20 between 13:56 and 14:02 UTC in the test container (LXC 9601 on cn-0001).
The portal was built from `main` d094d12 (`npm run build`) and started as
`node dist/main.js`. The trial was set up and stopped with `spike/trial/up.sh` and
`spike/trial/down.sh`:
- Foundry 14.371, dnd5e 6.1.2, Node.js 24.24.0, one license key, so one table.
- The release came from the unpacked Foundry already in the container, put into the cache;
  nothing was downloaded and the Foundry account was not set.
- The directory was slapd with the fixture's people in FreeIPA's layout, over LDAPS with
  its own CA.
- The membership refresh ran every minute.
- The owner put the license key into a root-only file in the container for this trial.
  `up.sh` only sourced it into the portal's environment; nobody read it, and it was
  removed with `shred -u` at the end. The admin password and portal key were generated
  for the trial and shredded afterwards too.
- The portal ran as root in the container (the image runs it as UID 1000).

The browser was Chromium (the desktop app's built-in browser) on a Mac, through an SSH
tunnel: alice used `http://localhost:18080` and bob used `http://127.0.0.1:18080`, so each
had their own cookies.

1. **Start.** `/healthz` answered within a second. `ctl status` showed table 1 `signed`,
   the release `ok` (14.371) and dnd5e `ok`. The logo and favicon were shown.
2. **carol, who is not in the group, is refused.** 401 and "Wrong user name or password,
   or not a member of the group."
3. **alice signs in, creates a campaign, adds bob as a player, loads it and joins.**
   - The load took about 3 s.
   - Join opened Foundry's `/play/1/game` through the proxy, with dnd5e's welcome
     screen.
   - The player list showed "Alice Archer [GM]".
4. **bob signs in and joins.**
   - Foundry's player list showed "bob" and "Alice Archer [GM]".
   - `api/status` counted 2 users.
5. **bob tries to load his own new campaign onto the busy table and is refused.** 409:
   "People are playing at that table. Only the admin can load another campaign there now."
6. **bob is taken out of the group and blocked in the running world.**
   - The test directory's `tabletop` group lost bob (`spike/trial/remove-bob.sh`).
   - The next refresh, 51 s later, set bob to "removed" in both campaigns, including the
     one he owns. The audit log got a `member-sync` line by `directory`.
   - Foundry dropped bob's game (users: 1) and sent his tab to `/play/1/join`. The proxy
     answered that with 403 "Not allowed. Join this table from the portal."
   - bob's portal session showed no campaigns. `/play/1/game` gave 403.
7. **The admin force-unloads the table while alice plays.**
   - The emergency admin signed in. `/admin` showed:
     - the sign-in method (LDAP);
     - the release and dnd5e installed;
     - the EULA not accepted;
     - table 1 signed with the campaign and 1 user;
     - the last membership refresh;
     - the portal's and the table's log tails.
   - Unload stopped Foundry. The audit log got `force-unload` by `admin`. alice's tab went
     to `/play/1/no`, which the proxy answered with 403.
8. **SIGTERM with a player connected.**
   - The campaign was loaded again and alice joined.
   - `kill -TERM` on the portal: it exited 0 within about 0.1 s. The audit log got
     `unload` by `shutdown`.
   - No Foundry process was left, and `portal/ctl.sock` was removed.
9. **No secret in what the portal wrote or showed.** `spike/trial/scan.sh` counted the
   license key, the admin password, the portal key and the LDAP bind password in:
   - the portal's output;
   - `portal/audit.log`;
   - table 1's Foundry logs;
   - `ctl status`.

   The count was 0 for each. The SHA-256 of table 1's `Config/license.json` was unchanged.

Found in the trial:
- A member who is taken out of the group keeps their portal session until it expires
  (12 h). It shows them no campaigns and the proxy refuses them, but it still offers
  "New campaign", because the group is checked only at sign-in.
- A person who had not signed in to the portal before a campaign was loaded is named by
  their uid in Foundry ("bob") until the next load.
- After an unload or a block, Foundry sends players to `/play/<n>/no` or `/play/<n>/join`,
  and the proxy shows them a bare "Not allowed" text with no way back to the portal.
- Foundry's User Configuration lets a player change their own password. The portal's join
  uses a password it derives, so a join after such a change is expected to fail until the
  next load sets the password again. This was seen in the dialog, not tried.

## Not tried

On the real Foundry or the real services, these are only covered by tests against fakes and
fixtures:
- The EULA step on `/admin` and signing a new table's license. The owner accepts the EULA,
  and the only key's table was signed before.
- A Foundry release the portal unpacked itself, started. On 2026-12-22 portal 0.2.1 took the
  real 14.371 zip in production, by download and by upload, and refused it for npm's links
  in `node_modules/.bin/`. With those left out, the same zip unpacks with the portal's code
  on a Mac (20,172 files, no links); it was not started from there.
- OIDC (tested against an in-process `oidc-provider`), FreeIPA and authentik, and
  `OPSTEND_DIRECTORY_*` against a real OpsTend.
- Module installs from GitHub.
- Two tables at once (one license key), and a portal behind OpsTend's gateway or TLS.
- Browsers other than Chromium.
- A SIGTERM while a load is in flight. Exit 0 within 30 s assumes no load takes longer than
  about 13 s at that moment; otherwise the 28 s guard kills Foundry and exits 1.
- Admin sign-in rate limits on the real Foundry.
- `externalAdminAuth`.
- The changes after the final review, which came after this trial, against the real Foundry,
  except the session check above:
  - people who left the group being signed out;
  - the portal closing game sockets;
  - the password reset at join;
  - the `key-changed` and `duplicate-key` license states and "Reset license";
  - Foundry's reduced environment.

  They are tested against the fake.
- Admins from Directory groups ([design-admins.md](design-admins.md), `admin_groups`). Only
  tests cover them:
  - sign-in through admin groups, a missing admin group, nested groups and the reserved
    `admin`: against the slapd fixture;
  - OIDC with and without a Directory: with stubbed claims and a stubbed Directory;
  - the session rules and the sign-out of an admin who left: in the web layer with a stubbed
    membership gate, and in the refresh with stubbed group reads;
  - a non-member admin's Gamemaster user, and its block when they leave: against the fake
    Foundry.

  Not tried: FreeIPA or OpsTend's `opstend-admins`, the real Foundry, and a browser.
- The outbound proxy (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`, as OpsTend sets them). Only
  tests cover it (`test/egress.test.ts`), each against a small proxy in the test that records
  what it is asked for and refuses it:
  - the release download (`foundryvtt.com`), the dnd5e download (`github.com`) and the OIDC
    discovery ask the proxy for a tunnel to their host;
  - plain http goes to `HTTP_PROXY` as a proxy request; a host in `NO_PROXY` and every request
    without the variables connect directly;
  - Foundry's process gets the variables and `NODE_USE_ENV_PROXY=1`, and a Node child with that
    environment sends its `fetch` to `api.foundryvtt.com` through the proxy.
  Not tried: OpsTend's squid, a download that completes through a proxy, and the real Foundry
  signing a license through it. That proof comes on the production table after the release.
- The image, the OpsTend adapter and the installer are tried by the delivery
  ([delivery-tried.md](delivery-tried.md)).
