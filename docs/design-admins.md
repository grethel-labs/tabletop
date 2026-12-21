# Design: admins from the fleet, the emergency password made by OpsTend

Status: draft for approval. Date: 2026-12-21. Amends I2 and I5 of
[design-delivery.md](design-delivery.md); everything else there stands.

## Intent

At the first installation through OpsTend the owner had to invent and type a password
for the emergency admin, and only that one account could run the portal: accept
Foundry's license agreement, see every campaign, free a table. The owner asked for two
things: whoever administers the fleet administers the portal, and the emergency
password is made by OpsTend and kept in OpenBao, not typed by a person.

## Goals

1. **Admins from a Directory group.** A new setting `admin_groups`: direct members of
   any of these groups are admins of the portal after signing in (LDAP or OpenID
   Connect), with everything the emergency admin can do today.
2. **The emergency password is generated.** `admin_password` gets `generate: true`.
   Left empty, OpsTend makes it and keeps it in OpenBao; an OpsTend administrator can
   reveal it there (recorded) for the day the Directory is down.
3. Nothing changes for an installation that leaves `admin_groups` empty: only the
   emergency admin is admin, as in 0.1.0.

## Non-goals

- Admins per campaign or other roles; a group for game masters.
- Nested groups (as for players, only direct members count).
- Changes to `opstend`, `directory` or `identity`. The guided installation with Zorec
  (values proposed, secrets typed into OpenBao only) is OpsTend's work and was handed
  to its coordinator on 2026-12-21.

## Anti-goals

- A person who left the admin groups keeping admin rights past the next membership
  refresh.
- An admin session that survives a change of the emergency password or of the admin's
  groups unnoticed.
- The generated password in a log, a job, the portal's pages or its error texts.
- The Directory's `admin` person (reserved uid) getting in through `admins`.

## Approaches considered

1. **A group setting in the portal (chosen).** The portal already reads groups from the
   Directory for the players; the admin groups are read the same way. Works under
   OpsTend, on the VM and in the LXC, with LDAP and with OpenID Connect.
2. **OpsTend's role in a header** (the entry's `forward_auth` passes the role). Ties the
   portal to OpsTend's entry and leaves VM and LXC without it. Rejected, as approach C
   of design-delivery.md.
3. **Only generate the password, no group.** Smaller, but the owner would still have to
   reveal a password for every admin task, which is what the request wants to avoid.

## The design

### Settings (I2, amended)

| Name | Kind | Default | Notes |
| --- | --- | --- | --- |
| `admin_password` | secret, **generated** | – | the emergency admin `admin`; OpsTend makes it when left empty; at least 16 characters if typed |
| `admin_groups` | string | `opstend-admins` | **new.** Comma-separated Directory groups; their direct members are admins. Empty: only the emergency admin |

`admin_password` stays required by the portal: an installation outside OpsTend (VM,
LXC) still sets it in `/etc/tabletop/tabletop.env`.

### Who is let in, and as what

- A person is let in if they are a direct member of `group` **or** of one of
  `admin_groups`. They are an admin if they are a direct member of one of
  `admin_groups`. Reserved uids (`admin`, `tabletop-portal`) stay refused everywhere.
- With OpenID Connect and LDAP, membership is read in the Directory at sign-in, as for
  players (Decision 3 of design-delivery.md). Without LDAP the token's `groups` claim
  decides, the same way.
- A group of `admin_groups` that does not exist counts as empty; the admin page says
  which group was not found. It never stops the portal.

### Sessions and the refresh

- A Directory admin's session is a person's session with `admin: true` under the
  session key, not the emergency admin's key. The emergency admin's session keeps its
  own key, salted with its password, as today.
- The membership refresh also reads `admin_groups`. Someone who left them is signed out
  at the next refresh (as players who leave `group` are today); at the next sign-in
  they come back as a player if they are still in `group`.
- The admin flag is taken at sign-in, never from the cookie alone: a session whose
  person is no longer an admin at the refresh is ended, not quietly downgraded.

### In Foundry

A Directory admin joins a table under their own `uid`, like a player. Joining a
campaign they are not a member of gives them the rights admins have today in the rules
(`rules.ts`); what role they get in the world is the same as the emergency admin's.

### Adapter (I5, amended)

- `admin_password`: `generate: true`, help text: OpsTend makes it; reveal it in OpsTend
  only when the Directory cannot be reached.
- `admin_groups`: string, default `opstend-admins`, `env: TABLETOP_ADMIN_GROUPS`,
  help: the groups whose members run the portal, such as the group mapped to OpsTend's
  administrators.
- The adapter's install notes no longer ask the owner to sign in as `admin` to accept
  the license agreement; any admin can.

### Release

`feat` with `release:minor`: 0.2.0. An installation of 0.1.0 keeps its typed
password (a generated secret is made only when the value is empty).

## Decided by the owner

- Every OpsTend admin is an admin of the portal; the emergency secret is made in
  OpenBao (2026-12-21).

## My calls (correct me)

- Default `opstend-admins`: the group OpsTend's own documentation maps to its
  administrators. FreeIPA's `admins` is left out of the default: it holds the
  Directory's own `admin`, and the portal reserves that uid.
- Admin-group members are let in even if they are not in `group`.
- Several groups, comma-separated, because fleets map more than one group to admins.

## Left to the builders

- A (portal): `src/config.ts`, `src/auth/*`, `src/membership.ts`, the admin page note
  for a missing group; tests for every rule above, including the refresh sign-out.
- B (delivery): `integration/opstend/adapter.yaml`, `/etc/tabletop/tabletop.env`
  template, README, `docs/` and the release.
