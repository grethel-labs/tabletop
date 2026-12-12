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

## Not tried

- Admin sign-in rate limits on the real Foundry.
- `externalAdminAuth`.
- Two Foundry processes running worlds at once.
