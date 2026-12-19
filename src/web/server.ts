// The portal's web server: shared helpers for sessions and CSRF, the health check, the
// stylesheet, and the page routes from ./pages.
import formbody from "@fastify/formbody";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { ldapMembers, ldapSignIn } from "../auth/ldap.ts";
import { admitOidc, oidcFinish, oidcStart } from "../auth/oidc.ts";
import { RateLimit } from "../auth/ratelimit.ts";
import type { CampaignStore } from "../campaigns.ts";
import type { Config } from "../config.ts";
import type { Layout } from "../layout.ts";
import type { People } from "../people.ts";
import { type AuthOps, type TableOps, TableRefused } from "../ports.ts";
import type { Person } from "../rules.ts";
import { type Html, message, SECURITY_HEADERS, type Viewer } from "./html.ts";
import { adminRoutes } from "./pages/admin.ts";
import { campaignRoutes } from "./pages/campaign.ts";
import { homeRoutes } from "./pages/home.ts";
import { signinRoutes } from "./pages/signin.ts";
import { Cookies, sameToken, type Session } from "./session.ts";
import { CSS } from "./style.ts";

export interface WebDeps {
  cfg: Config;
  layout: Layout;
  campaigns: CampaignStore;
  tables: TableOps;
  auth: AuthOps;
  people: People;
  clock: () => number;
  // One line per event; never a secret, cookie, code or password. Default: console.log.
  log?: (line: string) => void;
}

// The sign-in functions main passes as deps.auth.
export const directoryAuth: AuthOps = { ldapSignIn, ldapMembers, oidcStart, oidcFinish, admitOidc };

// What the page modules share.
export interface Web {
  cfg: Config;
  campaigns: CampaignStore;
  tables: TableOps;
  auth: AuthOps;
  people: People;
  clock: () => number;
  log: (line: string) => void;
  cookies: Cookies;
  rate: RateLimit;
  // publicUrl without a trailing slash.
  base: string;
  session(req: FastifyRequest): Session | undefined;
  // For GET pages: the session, or a redirect to /signin has been sent.
  signedIn(req: FastifyRequest, reply: FastifyReply): Session | undefined;
  // For every POST but sign-in: the session if the form's csrf matches it, or 403 has been sent.
  posting(req: FastifyRequest, reply: FastifyReply): Session | undefined;
  field(req: FastifyRequest, name: string): string | undefined;
  send(reply: FastifyReply, status: number, page: Html): FastifyReply;
  // A load or unload that threw: the manager's refusal is shown (409), anything else logged (500).
  failed(reply: FastifyReply, s: Session, what: string, e: unknown): FastifyReply;
}

export const viewer = (s: Session): Viewer => ({ name: s.name, admin: s.admin, csrf: s.csrf });
export const personOf = (s: Session): Person => ({ uid: s.uid, name: s.name, admin: s.admin });

function makeWeb(deps: WebDeps): Web {
  const cookies = new Cookies(deps.cfg.portalKey, deps.cfg.publicUrl.startsWith("https:"), deps.clock);
  const field = (req: FastifyRequest, name: string): string | undefined => {
    const body = req.body;
    if (typeof body !== "object" || body === null || !Object.hasOwn(body, name)) return undefined;
    const v = (body as Record<string, unknown>)[name];
    return typeof v === "string" ? v : undefined;
  };
  const send = (reply: FastifyReply, status: number, page: Html): FastifyReply =>
    reply.code(status).headers(SECURITY_HEADERS).type("text/html; charset=utf-8").send(page.value);
  const session = (req: FastifyRequest) => cookies.session(req.headers.cookie);
  const log = deps.log ?? ((line: string) => console.log(line));
  return {
    cfg: deps.cfg,
    campaigns: deps.campaigns,
    tables: deps.tables,
    auth: deps.auth,
    people: deps.people,
    clock: deps.clock,
    log,
    cookies,
    rate: new RateLimit(10, 5 * 60_000, deps.clock),
    base: deps.cfg.publicUrl.replace(/\/+$/, ""),
    session,
    signedIn(req, reply) {
      const s = session(req);
      if (!s) reply.redirect("/signin");
      return s;
    },
    posting(req, reply) {
      const s = session(req);
      const csrf = field(req, "csrf");
      if (s && csrf !== undefined && sameToken(csrf, s.csrf)) return s;
      send(reply, 403, message("Refused", "This form has expired or did not come from this portal. Go back, reload the page and try again."));
      return undefined;
    },
    field,
    send,
    failed(reply, s, what, e) {
      if (e instanceof TableRefused) return send(reply, 409, message("Refused", e.message, viewer(s)));
      log(`web: ${what} failed: ${e instanceof Error ? e.name : "error"}`);
      return send(reply, 500, message("Something went wrong", `The ${what} did not finish. The admin can see the log.`, viewer(s)));
    },
  };
}

export function buildServer(deps: WebDeps): FastifyInstance {
  const app = Fastify({
    logger: false,
    trustProxy: deps.cfg.trustedProxies.length > 0 ? deps.cfg.trustedProxies : false,
  });
  app.register(formbody);
  const web = makeWeb(deps);

  app.get("/healthz", async () => ({ ok: true }));
  app.get("/style.css", async (_req, reply) =>
    reply.type("text/css; charset=utf-8").header("cache-control", "public, max-age=3600").send(CSS),
  );

  signinRoutes(app, web);
  homeRoutes(app, web);
  campaignRoutes(app, web);
  adminRoutes(app, web);

  app.setNotFoundHandler((_req, reply) => web.send(reply, 404, message("Not found", "There is nothing here.")));
  // Fastify's own errors (a body too large, a bad content type) keep their status; anything
  // else is logged by route and error name only (the URL may hold an OIDC code).
  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    const status = typeof err.statusCode === "number" && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500;
    if (status === 500) web.log(`web: ${req.method} ${req.routeOptions.url ?? "?"} failed: ${err.name}`);
    return web.send(reply, status, message(status === 500 ? "Something went wrong" : "Bad request", status === 500 ? "The portal could not finish this. The log has the details." : "The portal could not read this request."));
  });
  return app;
}
