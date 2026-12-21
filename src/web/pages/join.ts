// One-click Join: the portal joins the running world as the member (docs/foundry-contract.md
// "Join (server-side)") and hands Foundry's session to the browser under the table's prefix. The
// table manager keeps the session as this person's: the proxy forwards it for nobody else.
import type { FastifyInstance } from "fastify";
import { JoinRefused } from "../../foundry/live.ts";
import { canPlay, canSee, isEmergencyAdmin } from "../../rules.ts";
import { message } from "../html.ts";
import { personOf, viewer, type Web } from "../context.ts";

export function joinRoutes(app: FastifyInstance, web: Web): void {
  const secure = web.cfg.publicUrl.startsWith("https:");

  app.post<{ Params: { id: string } }>("/campaigns/:id/join", async (req, reply) => {
    const s = web.posting(req, reply);
    if (!s) return reply;
    const p = personOf(s);
    const c = web.campaigns.get(req.params.id);
    if (!c || !canSee(p, c)) return web.send(reply, 404, message("Not found", "There is nothing here.", viewer(s)));
    if (isEmergencyAdmin(p)) {
      return web.send(reply, 403, message("Refused", "The emergency admin does not play. Sign in as a person to join.", viewer(s)));
    }
    const t = (await web.tables.views()).find((v) => v.campaignId === c.id);
    const table = t && web.tables.table(t.n);
    if (!t || !table || web.tables.loaded(t.n) !== c.id) {
      return web.send(reply, 409, message("Not running", "This campaign is not loaded at a table. Load it first.", viewer(s)));
    }
    if (!canPlay(p, t, c)) return web.send(reply, 403, message("Refused", "Only members of this campaign join it.", viewer(s)));

    let session: string;
    try {
      session = await web.tables.join(p, c.id, t.n);
    } catch (e) {
      if (!(e instanceof JoinRefused)) return web.failed(reply, s, "join", e);
      web.log(`table ${t.n}: ${e.message}`);
      return web.send(reply, 502, message("Not let in", "The table did not let you in. Try again; if it keeps failing, the admin can see the log.", viewer(s)));
    }
    web.log(`table ${t.n}: ${p.uid} joined ${c.id}`);
    return reply
      .header("set-cookie", `session=${session}; Path=/play/${t.n}/; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`)
      .redirect(`/play/${t.n}/game`, 303);
  });
}
