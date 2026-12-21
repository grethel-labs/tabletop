// The portal's web server: shared helpers for sessions and CSRF, the health check, the
// stylesheet, and the page routes from ./pages.
import formbody from "@fastify/formbody";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { ldapAccess, ldapMembers, ldapSignIn } from "../auth/ldap.ts";
import { admitOidc, oidcFinish, oidcStart } from "../auth/oidc.ts";
import { RateLimit } from "../auth/ratelimit.ts";
import type { CampaignStore } from "../campaigns.ts";
import type { Config } from "../config.ts";
import type { Brand } from "../brand.ts";
import type { Layout } from "../layout.ts";
import type { People } from "../people.ts";
import { type AdminOps, type AuthOps, type MemberGate, type TableOps, TableRefused } from "../ports.ts";
import { attachProxy } from "../proxy.ts";
import { isEmergencyAdmin } from "../rules.ts";
import { LEFT_ADMINS, LEFT_GROUP, viewer, type Web } from "./context.ts";
import { type Html, message, SECURITY_HEADERS, withBrand } from "./html.ts";
import { adminRoutes } from "./pages/admin.ts";
import { campaignRoutes } from "./pages/campaign.ts";
import { homeRoutes } from "./pages/home.ts";
import { joinRoutes } from "./pages/join.ts";
import { signinRoutes } from "./pages/signin.ts";
import { Cookies, sameToken, type Session } from "./session.ts";
import { PATTERNS } from "./patterns.ts";
import { CSS } from "./style.ts";
import { trustOf } from "./trust.ts";

export interface WebDeps {
  cfg: Config;
  layout: Layout;
  campaigns: CampaignStore;
  tables: TableOps;
  auth: AuthOps;
  people: People;
  admin: AdminOps;
  // Who left the Directory's group (the membership refresh); without it nobody is refused.
  members?: MemberGate;
  // The brand files read at start (readBrand); without them pages have no logo or favicon.
  brand?: Brand;
  clock: () => number;
  // One line per event; never a secret, cookie, code or password. Default: console.log.
  log?: (line: string) => void;
}

// The sign-in functions main passes as deps.auth.
export const directoryAuth: AuthOps = { ldapSignIn, ldapMembers, ldapAccess, oidcStart, oidcFinish, admitOidc };

function makeWeb(deps: WebDeps): Web {
  const cookies = new Cookies(deps.cfg.portalKey, deps.cfg.publicUrl.startsWith("https:"), deps.clock, deps.cfg.adminPassword);
  const field = (req: FastifyRequest, name: string): string | undefined => {
    const body = req.body;
    if (typeof body !== "object" || body === null || !Object.hasOwn(body, name)) return undefined;
    const v = (body as Record<string, unknown>)[name];
    return typeof v === "string" ? v : undefined;
  };
  const brand = deps.brand ?? new Map();
  const send = (reply: FastifyReply, status: number, page: Html): FastifyReply =>
    reply.code(status).headers(SECURITY_HEADERS).type("text/html; charset=utf-8").send(withBrand(page.value, brand));
  const log = deps.log ?? ((line: string) => console.log(line));
  // A genuine session ends once its person has left the group, or an admin's once they left the
  // admin groups (never the emergency admin's).
  const valid = (s: Session): boolean => isEmergencyAdmin(s) || !deps.members?.left(s.uid, s.iat, s.admin);
  const session = (req: FastifyRequest): Session | undefined => {
    const s = cookies.session(req.headers.cookie);
    return s && valid(s) ? s : undefined;
  };
  // Foundry's session on every table's path, cleared: a sign-in, a sign-out or a person who left
  // the group leaves no Foundry session behind in the browser.
  const tableCookies = deps.cfg.licenseKeys.map(
    (_key, i) => `session=; Path=/play/${i + 1}/; Max-Age=0; HttpOnly; SameSite=Strict${deps.cfg.publicUrl.startsWith("https:") ? "; Secure" : ""}`,
  );
  // A genuine session whose person left the group: signed out, and told why.
  const signOutLeft = (req: FastifyRequest, reply: FastifyReply): boolean => {
    const s = cookies.session(req.headers.cookie);
    if (!s || valid(s)) return false;
    log(`session: ${s.uid} is no longer in ${s.admin ? "an admin group" : "the group"}; signed out`);
    reply.header("set-cookie", [cookies.clear("session"), ...tableCookies]);
    reply.redirect(`/signin?notice=${s.admin ? LEFT_ADMINS : LEFT_GROUP}`, 303);
    return true;
  };
  return {
    cfg: deps.cfg,
    campaigns: deps.campaigns,
    tables: deps.tables,
    auth: deps.auth,
    people: deps.people,
    admin: deps.admin,
    clock: deps.clock,
    log,
    cookies,
    rate: new RateLimit(10, 5 * 60_000, deps.clock),
    adminRate: new RateLimit(10, 5 * 60_000, deps.clock),
    base: deps.cfg.publicUrl.replace(/\/+$/, ""),
    session,
    valid,
    tableCookies,
    signedIn(req, reply) {
      const s = session(req);
      if (!s && !signOutLeft(req, reply)) reply.redirect("/signin");
      return s;
    },
    posting(req, reply) {
      const s = session(req);
      if (!s && signOutLeft(req, reply)) return undefined;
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

// The portal's pages, and the gated proxy under /play/<n>/ on the same server.
export function buildServer(deps: WebDeps): FastifyInstance {
  const trusted = trustOf(deps.cfg.trustedProxies);
  const app = Fastify({
    logger: false,
    trustProxy: deps.cfg.trustedProxies.length > 0 ? (address: string) => trusted(address) : false,
  });
  app.register(formbody);
  const web = makeWeb(deps);
  const proxy = attachProxy(app.server, {
    publicUrl: deps.cfg.publicUrl,
    campaigns: deps.campaigns,
    tables: deps.tables,
    session: (header) => web.cookies.session(header),
    valid: web.valid,
    trusted,
    log: web.log,
  });
  deps.tables.watch(proxy.recheck);
  deps.members?.watch(proxy.recheck);
  app.addHook("preClose", async () => proxy.close());

  app.get("/healthz", async () => ({ ok: true }));
  app.get("/style.css", async (_req, reply) =>
    reply.type("text/css; charset=utf-8").header("cache-control", "public, max-age=3600").send(CSS),
  );
  // The ornament (src/web/patterns.ts), built once; the stylesheet uses the files as masks.
  app.get<{ Params: { name: string } }>("/pattern-:name", async (req, reply) => {
    const m = /^([a-z]+)\.svg$/.exec(req.params.name);
    const body = m && Object.hasOwn(PATTERNS, m[1]!) ? PATTERNS[m[1]!] : undefined;
    if (!body) return web.send(reply, 404, message("Not found", "There is nothing here."));
    return reply.code(200).headers(SECURITY_HEADERS).header("cache-control", "public, max-age=86400").type("image/svg+xml").send(body);
  });
  const brand = deps.brand ?? new Map();
  app.get<{ Params: { name: string } }>("/brand/:name", async (req, reply) => {
    const file = brand.get(req.params.name);
    if (!file) return web.send(reply, 404, message("Not found", "There is nothing here."));
    return reply.code(200).headers(SECURITY_HEADERS).header("cache-control", "public, max-age=86400").type(file.type).send(file.body);
  });

  signinRoutes(app, web);
  homeRoutes(app, web);
  campaignRoutes(app, web);
  joinRoutes(app, web);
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
