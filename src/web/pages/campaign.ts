// A campaign: create, settings (title and members), delete, and load onto a table.
// Someone who may not see a campaign gets the same 404 as for one that does not exist.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isReservedUid } from "../../auth/admin.ts";
import { LdapUnavailable } from "../../auth/ldap.ts";
import type { Campaign, Role } from "../../campaigns.ts";
import { canDelete, canLoad, canManage, canSee, isEmergencyAdmin, type LoadDecision, type Person } from "../../rules.ts";
import { CONFIRM_DELETE, csrfField, document, html, type Html, message, type Viewer } from "../html.ts";
import { DIRECTORY_DOWN, knownPeople, PEOPLE_UNREADABLE, personOf, ROLE_NAMES, viewer, type Web } from "../context.ts";
import type { Session } from "../session.ts";

const MAX_TITLE = 100;
type Choice = "gm" | "player" | "none";
const PICKS: readonly Choice[] = ["none", "player", "gm"];
const PICK_NAMES: Record<Choice, string> = { none: "Not a member", player: "Player", gm: "Game master" };

const REFUSALS: Record<Exclude<LoadDecision, { ok: true }>["reason"], string> = {
  "not-member": "Only members of a campaign can load it.",
  "in-use": "People are playing at that table. Only the admin can load another campaign there now.",
  "loaded-elsewhere": "This campaign already runs at another table. Unload it there first.",
};

// A title of 1 to 100 characters without control characters, or undefined.
function cleanTitle(raw: string | undefined): string | undefined {
  const t = raw?.trim();
  return t && t.length <= MAX_TITLE && !/[\u0000-\u001f\u007f]/.test(t) ? t : undefined;
}

type Picks = { people: Person[] } | { error: string };

// Who may be picked as a member: the group's current members with a Directory, otherwise the
// people who signed in (`known`, people.json read once; undefined when damaged). Never a reserved uid.
async function pickable(web: Web, id: string, known: Person[] | undefined): Promise<Picks> {
  let list: Person[];
  if (web.cfg.ldap) {
    try {
      list = await web.auth.ldapMembers(web.cfg.ldap, web.cfg.group);
    } catch (e) {
      if (!(e instanceof LdapUnavailable)) throw e;
      web.log(`campaign ${id}: member list: the directory cannot be reached: ${e.message}`);
      return { error: DIRECTORY_DOWN };
    }
  } else {
    if (!known) return { error: PEOPLE_UNREADABLE };
    list = known;
  }
  return { people: list.filter((p) => !isReservedUid(p.uid)).sort((a, b) => a.name.localeCompare(b.name)) };
}

function hidden(web: Web, reply: FastifyReply, s: Session): FastifyReply {
  return web.send(reply, 404, message("Not found", "There is nothing here.", viewer(s)));
}

function visible(web: Web, s: Session, id: string): Campaign | undefined {
  const c = web.campaigns.get(id);
  return c && canSee(personOf(s), c) ? c : undefined;
}

// The owner is a game master, or removed by the directory refresh once they left the group (R30,
// R31). A removed owner who is in the group again can be set back to game master; that is the
// only change a web edit makes to the owner.
function ownerRow(c: Campaign, offered: Set<string>, nameOf: (uid: string) => string): Html {
  const who = html`${nameOf(c.owner)} <span class="muted">(${c.owner})</span>`;
  if (c.members[c.owner] !== "removed") return html`<tr><td>${who}</td><td>Owner, game master</td></tr>`;
  if (!offered.has(c.owner)) return html`<tr><td>${who}</td><td>Owner, removed (not in the group)</td></tr>`;
  return html`<tr><td>${who}</td><td>Owner, removed <label><input type="checkbox" name="m.${c.owner}" value="gm"> Set back to game master</label></td></tr>`;
}

// Names come from the picker, then from people.json, then the uid itself.
function membersSection(v: Viewer, c: Campaign, manage: boolean, found: Picks | undefined, known: Person[] | undefined): Html {
  const picks = found && "people" in found ? found.people : undefined;
  const names = new Map([...(known ?? []), ...(picks ?? [])].map((p) => [p.uid, p.name]));
  const nameOf = (uid: string) => names.get(uid) ?? uid;
  const active = Object.entries(c.members).filter(([, r]) => r === "gm" || r === "player");
  const readOnly = html`<ul>${active.map(([uid, r]) => html`<li>${nameOf(uid)} <span class="muted">(${uid})</span>: ${ROLE_NAMES[r]}${uid === c.owner ? ", owner" : ""}</li>`)}</ul>`;
  if (!manage) return readOnly;
  if (!picks) return html`<p class="notice">${found && "error" in found ? found.error : ""} The member list cannot be changed now.</p>${readOnly}`;
  const offered = new Set(picks.map((p) => p.uid));
  const gone = active.filter(([uid]) => uid !== c.owner && !offered.has(uid));
  const roleOf = (uid: string): Choice => {
    const r = Object.hasOwn(c.members, uid) ? c.members[uid] : undefined;
    return r === "gm" || r === "player" ? r : "none";
  };
  return html`<form method="post" action="/campaigns/${c.id}">${csrfField(v)}<input type="hidden" name="members" value="1">
<table><tbody>
${ownerRow(c, offered, nameOf)}
${picks
  .filter((p) => p.uid !== c.owner)
  .map(
    (p) => html`<tr><td>${p.name} <span class="muted">(${p.uid})</span></td><td><select name="m.${p.uid}" aria-label="Role of ${p.name}">${PICKS.map(
      (k) => html`<option value="${k}"${roleOf(p.uid) === k ? html` selected` : ""}>${PICK_NAMES[k]}</option>`,
    )}</select></td></tr>`,
  )}
</tbody></table>
<button class="primary">Save members</button></form>
${gone.length > 0
  ? html`<p class="muted">Not in the group any more (blocked at the next membership refresh): ${gone.map(([uid], i) => html`${i > 0 ? ", " : ""}${nameOf(uid)}`)}</p>`
  : ""}`;
}

async function campaignPage(web: Web, s: Session, c: Campaign): Promise<Html> {
  const p = personOf(s);
  const v = viewer(s);
  const manage = canManage(p, c);
  const known = knownPeople(web);
  const found = manage ? await pickable(web, c.id, known) : undefined;
  const body = html`<h1>${c.title}</h1>
${manage
  ? html`<section class="card"><form method="post" action="/campaigns/${c.id}" class="row">${csrfField(v)}
<label>Title <input name="title" value="${c.title}" maxlength="${MAX_TITLE}" required></label>
<button class="primary">Save title</button></form></section>`
  : ""}
<section class="card">
<h2>Members</h2>
${membersSection(v, c, manage, found, known)}
</section>
${canDelete(p, c)
  ? html`<section class="card">
<h2>Delete</h2>
<form method="post" action="/campaigns/${c.id}/delete" onsubmit="${CONFIRM_DELETE}">${csrfField(v)}
<button class="danger">Delete this campaign</button></form>
</section>`
  : ""}`;
  return document(c.title, body, v);
}

// The members the form asks for. Only offered people change; someone taken off becomes "removed"
// (Foundry blocks them), never dropped. For the owner a form may only ask for "gm" (back from
// removed) or leave them out (stored role kept): only the directory removes an owner (R31), and
// an owner is never a player. A string: why the form is refused.
function membersFrom(web: Web, req: FastifyRequest, c: Campaign, picks: Person[]): Record<string, Role> | string {
  const next = new Map<string, Role>(Object.entries(c.members));
  for (const p of picks) {
    const want = web.field(req, `m.${p.uid}`);
    if (want === undefined) continue;
    if (p.uid === c.owner && want !== "gm") return "Only the directory removes the owner, and the owner is never a player.";
    if (want === "gm" || want === "player") next.set(p.uid, want);
    else if (want === "none") {
      if (next.has(p.uid)) next.set(p.uid, "removed");
    } else return "A role is game master, player or not a member.";
  }
  return Object.fromEntries(next);
}

const sameMembers = (a: Record<string, Role>, b: Record<string, Role>): boolean =>
  Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, r]) => Object.hasOwn(b, k) && b[k] === r);

export function campaignRoutes(app: FastifyInstance, web: Web): void {
  app.post("/campaigns", async (req, reply) => {
    const s = web.posting(req, reply);
    if (!s) return reply;
    if (isEmergencyAdmin(s)) {
      return web.send(reply, 403, message("Refused", "The emergency admin does not own campaigns. Sign in as a person to create one.", viewer(s)));
    }
    const title = cleanTitle(web.field(req, "title"));
    if (!title) return web.send(reply, 400, message("Title needed", `A title has 1 to ${MAX_TITLE} characters.`, viewer(s)));
    // Only someone let in now owns a new campaign (in the group or an admin group): the Directory
    // is asked, not the last refresh.
    if (web.cfg.ldap) {
      let member: boolean;
      try {
        const now = await web.auth.ldapAccess(web.cfg.ldap, { group: web.cfg.group, adminGroups: web.cfg.adminGroups }, s.uid);
        member = now.member || now.admin;
      } catch (e) {
        if (!(e instanceof LdapUnavailable)) throw e;
        web.log(`campaign: create by ${s.uid}: the directory cannot be reached: ${e.message}`);
        return web.send(reply, 503, message("Not created", `${DIRECTORY_DOWN} The campaign was not created.`, viewer(s)));
      }
      if (!member) {
        web.log(`campaign: create by ${s.uid} refused: not in the group`);
        return web.send(reply, 403, message("Refused", "You are no longer a member of the group.", viewer(s)));
      }
    }
    const c = web.campaigns.create(title, s.uid);
    web.log(`campaign ${c.id}: created by ${s.uid}`);
    return reply.redirect(`/campaigns/${c.id}`, 303);
  });

  app.get<{ Params: { id: string } }>("/campaigns/:id", async (req, reply) => {
    const s = web.signedIn(req, reply);
    if (!s) return reply;
    const c = visible(web, s, req.params.id);
    if (!c) return hidden(web, reply, s);
    return web.send(reply, 200, await campaignPage(web, s, c));
  });

  app.post<{ Params: { id: string } }>("/campaigns/:id", async (req, reply) => {
    const s = web.posting(req, reply);
    if (!s) return reply;
    const c = visible(web, s, req.params.id);
    if (!c) return hidden(web, reply, s);
    if (!canManage(personOf(s), c)) return web.send(reply, 403, message("Refused", "Only game masters change a campaign.", viewer(s)));

    const rawTitle = web.field(req, "title");
    const title = rawTitle === undefined ? undefined : cleanTitle(rawTitle);
    if (rawTitle !== undefined && !title) return web.send(reply, 400, message("Title needed", `A title has 1 to ${MAX_TITLE} characters.`, viewer(s)));

    let current = c;
    let members: Record<string, Role> | undefined;
    if (web.field(req, "members") === "1") {
      const found = await pickable(web, c.id, web.cfg.ldap ? undefined : knownPeople(web));
      if ("error" in found) return web.send(reply, 503, message("Members not changed", `${found.error} The members were not changed.`, viewer(s)));
      // The directory call took time: a membership refresh, another edit or a delete may have
      // happened meanwhile. Build on the campaign as it is stored now, never on the earlier read.
      const fresh = visible(web, s, c.id);
      if (!fresh) return hidden(web, reply, s);
      if (!canManage(personOf(s), fresh)) return web.send(reply, 403, message("Refused", "Only game masters change a campaign.", viewer(s)));
      current = fresh;
      const asked = membersFrom(web, req, current, found.people);
      if (typeof asked === "string") return web.send(reply, 400, message("Bad request", asked, viewer(s)));
      members = asked;
    }

    // No await from here to the write: nothing can change the campaign in between.
    const changed = members !== undefined && !sameMembers(members, current.members);
    web.campaigns.update(c.id, { title, members: changed ? members : undefined });
    if (title !== undefined) web.log(`campaign ${c.id}: title changed by ${s.uid}`);
    if (changed) {
      web.log(`campaign ${c.id}: members changed by ${s.uid}`);
      try {
        await web.tables.memberChanged(c.id, s.uid);
      } catch (e) {
        // The saved list stands; the world follows it at the next load or refresh.
        web.log(`campaign ${c.id}: updating the running world failed: ${e instanceof Error ? e.name : "error"}`);
      }
    }
    return reply.redirect(`/campaigns/${c.id}`, 303);
  });

  app.post<{ Params: { id: string } }>("/campaigns/:id/delete", async (req, reply) => {
    const s = web.posting(req, reply);
    if (!s) return reply;
    const c = visible(web, s, req.params.id);
    if (!c) return hidden(web, reply, s);
    if (!canDelete(personOf(s), c)) return web.send(reply, 403, message("Refused", "Only the owner deletes a campaign.", viewer(s)));
    // Checked and removed under the tables' locks: a load under way finishes first, a later one
    // finds the campaign gone. Another delete may have come first.
    const removed = await web.tables.deleteIfUnloaded(c.id, () => {
      if (web.campaigns.get(c.id)) web.campaigns.remove(c.id, new Date(web.clock()));
    });
    if (!removed) return web.send(reply, 409, message("Still loaded", "This campaign runs at a table. Unload it first.", viewer(s)));
    web.log(`campaign ${c.id}: deleted by ${s.uid}`);
    return reply.redirect("/", 303);
  });

  app.post<{ Params: { id: string } }>("/campaigns/:id/load", async (req, reply) => {
    const s = web.posting(req, reply);
    if (!s) return reply;
    const c = visible(web, s, req.params.id);
    if (!c) return hidden(web, reply, s);
    const p = personOf(s);
    const raw = web.field(req, "table") ?? "";
    const views = await web.tables.views();
    const t = /^\d{1,4}$/.test(raw) ? views.find((x) => x.n === Number(raw)) : undefined;
    if (!t) return web.send(reply, 400, message("No such table", "Pick one of the tables on the home page.", viewer(s)));
    if (t.campaignId === c.id) return reply.redirect("/", 303);
    const decision = canLoad(p, c, t, views.some((x) => x.n !== t.n && x.campaignId === c.id));
    if (!decision.ok) return web.send(reply, 409, message("Refused", REFUSALS[decision.reason], viewer(s)));
    try {
      await web.tables.load(p, c.id, t.n);
    } catch (e) {
      return web.failed(reply, s, "load", e);
    }
    web.log(`table ${t.n}: ${c.id} loaded by ${p.uid}`);
    return reply.redirect("/", 303);
  });
}
