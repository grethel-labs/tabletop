// Home: my campaigns (role, where it runs, Join or Load), the tables, a new campaign; and unload.
// The emergency admin never plays (plan 2): no Join and no new campaign for them. An admin from a
// Directory group is a person and does both.
import type { FastifyInstance } from "fastify";
import type { Campaign } from "../../campaigns.ts";
import { canSee, canUnload, isEmergencyAdmin, type Person, type TableView } from "../../rules.ts";
import { csrfField, document, html, type Html, message, type Viewer } from "../html.ts";
import { BLOCKED, noticeOf, personOf, ROLE_NAMES, viewer, type Web } from "../context.ts";

function campaignRow(p: Person, v: Viewer, c: Campaign, views: TableView[]): Html {
  const role = Object.hasOwn(c.members, p.uid) ? ROLE_NAMES[c.members[p.uid]!] : undefined;
  const at = views.find((t) => t.campaignId === c.id);
  const where = at
    ? html`<span class="badge ${at.users > 0 ? "live" : "free"}">Table ${at.n}, ${at.users} playing</span>`
    : html`<span class="badge">Not loaded</span>`;
  const usable = views.filter((t) => t.campaignId !== undefined || t.blocked === undefined);
  // The picker starts on the first free table; with none free the browser shows the first one.
  const free = usable.find((t) => t.campaignId === undefined)?.n;
  const action = at
    ? isEmergencyAdmin(p)
      ? ""
      : html`<form method="post" action="/campaigns/${c.id}/join" class="inline">${csrfField(v)}<button class="primary">Join</button></form>`
    : usable.length > 0
      ? html`<form method="post" action="/campaigns/${c.id}/load" class="inline">${csrfField(v)}
<select name="table" aria-label="Table">${usable.map((t) => html`<option value="${t.n}"${t.n === free ? html` selected` : ""}>Table ${t.n}${t.campaignId ? " (in use)" : ""}</option>`)}</select>
<button class="primary">Load</button></form>`
      : "";
  return html`<tr><td><a href="/campaigns/${c.id}">${c.title}</a></td><td>${role ?? (p.admin ? "Admin" : "")}</td><td>${where}</td><td>${action}</td></tr>`;
}

// A table shows a campaign's title only to someone who may see that campaign.
function tableRow(p: Person, v: Viewer, t: TableView, c: Campaign | undefined): Html {
  const what = !t.campaignId
    ? t.blocked ? html`<span class="badge warn">${BLOCKED[t.blocked]}</span>` : html`<span class="badge free">Free</span>`
    : c && canSee(p, c)
      ? html`<a href="/campaigns/${c.id}">${c.title}</a>`
      : "Another campaign";
  const unload =
    t.campaignId && canUnload(p, t, c)
      ? html`<form method="post" action="/tables/${t.n}/unload" class="inline">${csrfField(v)}<button>Unload</button></form>`
      : "";
  return html`<tr><td>Table ${t.n}</td><td>${what}</td><td><span class="badge${t.users > 0 ? " live" : ""}">${t.users} connected</span></td><td>${unload}</td></tr>`;
}

export function homeRoutes(app: FastifyInstance, web: Web): void {
  app.get("/", async (req, reply) => {
    const s = web.signedIn(req, reply);
    if (!s) return reply;
    const p = personOf(s);
    const v = viewer(s);
    const views = await web.tables.views();
    const all = web.campaigns.list();
    const byId = new Map(all.map((c) => [c.id, c]));
    const mine = all.filter((c) => canSee(p, c));
    const notice = noticeOf(req.query);
    const body = html`${notice ? html`<p class="notice info">${notice}</p>
` : ""}<h1>Campaigns</h1>
<section class="card">
${mine.length > 0
  ? html`<table><thead><tr><th>Title</th><th>Role</th><th>Where</th><th></th></tr></thead>
<tbody>${mine.map((c) => campaignRow(p, v, c, views))}</tbody></table>`
  : html`<p class="muted empty">No campaigns yet.</p>`}
</section>
<section class="card">
<h2>Tables</h2>
${views.length > 0
  ? html`<table><tbody>${views.map((t) => tableRow(p, v, t, t.campaignId ? byId.get(t.campaignId) : undefined))}</tbody></table>`
  : html`<p class="muted empty">No tables: the portal has no license keys.</p>`}
</section>
${isEmergencyAdmin(p)
  ? ""
  : html`<section class="card">
<h2>New campaign</h2>
<form method="post" action="/campaigns" class="row">${csrfField(v)}
<label>Title <input name="title" maxlength="100" required></label>
<button class="primary">Create</button></form>
</section>`}`;
    return web.send(reply, 200, document("Home", body, v));
  });

  app.post<{ Params: { n: string } }>("/tables/:n/unload", async (req, reply) => {
    const s = web.posting(req, reply);
    if (!s) return reply;
    const p = personOf(s);
    const t = /^\d{1,4}$/.test(req.params.n) ? (await web.tables.views()).find((x) => x.n === Number(req.params.n)) : undefined;
    if (!t) return web.send(reply, 404, message("Not found", "There is nothing here.", viewer(s)));
    if (!t.campaignId) return reply.redirect("/", 303);
    if (!canUnload(p, t, web.campaigns.get(t.campaignId))) {
      return web.send(reply, 403, message("Refused", "Only a member of the loaded campaign can unload it, and only while nobody plays.", viewer(s)));
    }
    try {
      await web.tables.unload(p, t.n);
    } catch (e) {
      return web.failed(reply, s, "unload", e);
    }
    web.log(`table ${t.n}: unloaded by ${p.uid}`);
    return reply.redirect("/", 303);
  });
}
