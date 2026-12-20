// The emergency admin's page: sign-in methods, all tables and all campaigns. Task 14 adds the
// admin actions (EULA, force unload, modules, release upload) and their states.
import type { FastifyInstance } from "fastify";
import { document, html, message } from "../html.ts";
import { viewer, type Web } from "../context.ts";

export function adminRoutes(app: FastifyInstance, web: Web): void {
  app.get("/admin", async (req, reply) => {
    const s = web.signedIn(req, reply);
    if (!s) return reply;
    const v = viewer(s);
    if (!s.admin) return web.send(reply, 403, message("Refused", "This page is for the emergency admin.", v));
    const views = await web.tables.views();
    const campaigns = web.campaigns.list();
    const title = new Map(campaigns.map((c) => [c.id, c.title]));
    const methods = web.cfg.signIn.length > 0 ? web.cfg.signIn.map((m) => m.toUpperCase()).join(", ") : "none besides the emergency admin";
    const body = html`<h1>Admin</h1>
<p>Sign-in methods: ${methods}.</p>
<h2>Tables</h2>
${views.length > 0
  ? html`<table><tbody>${views.map(
      (t) => html`<tr><td>Table ${t.n}</td><td>${t.campaignId ? (title.get(t.campaignId) ?? t.campaignId) : html`<span class="muted">Free</span>`}</td><td>${t.users} connected</td></tr>`,
    )}</tbody></table>`
  : html`<p class="muted">No tables: the portal has no license keys.</p>`}
<h2>Campaigns</h2>
${campaigns.length > 0
  ? html`<table><tbody>${campaigns.map(
      (c) => html`<tr><td><a href="/campaigns/${c.id}">${c.title}</a></td><td>owner ${c.owner}</td><td>${Object.values(c.members).filter((r) => r !== "removed").length} members</td></tr>`,
    )}</tbody></table>`
  : html`<p class="muted">No campaigns.</p>`}`;
    return web.send(reply, 200, document("Admin", body, v));
  });
}
