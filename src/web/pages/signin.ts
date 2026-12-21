// Sign-in (LDAP, OIDC, emergency admin) and sign-out.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { adminSignIn } from "../../auth/admin.ts";
import { LdapUnavailable } from "../../auth/ldap.ts";
import { OidcRefused, OidcUnavailable } from "../../auth/oidc.ts";
import { isEmergencyAdmin, type Person } from "../../rules.ts";
import { document, html, type Html, raw } from "../html.ts";
import { DIRECTORY_DOWN, noticeOf, type Web } from "../context.ts";
import { newToken, sameToken } from "../session.ts";

const PROVIDER_DOWN = "The sign-in provider cannot be reached; try again later.";
const MAX_UID = 256;

// A notice on a 200 page informs (?notice=); on a refusal it warns.
function page(web: Web, csrf: string, notice?: string, info = false): Html {
  const { cfg } = web;
  const ldap = cfg.ldap
    ? html`<form method="post" action="/signin/ldap">
  <input type="hidden" name="csrf" value="${csrf}">
  <label>User name <input name="uid" autocomplete="username" required></label>
  <label>Password <input name="password" type="password" autocomplete="current-password" required></label>
  <button class="primary">Sign in</button>
</form>`
    : "";
  const oidc = cfg.oidc ? html`<p><a href="/signin/oidc">Sign in with your fleet account</a></p>` : "";
  const adminForm = html`<form method="post" action="/signin/admin">
  <input type="hidden" name="csrf" value="${csrf}">
  <label>Admin password <input name="password" type="password" autocomplete="current-password" required></label>
  <button${cfg.ldap || cfg.oidc ? "" : raw(' class="primary"')}>Sign in as admin</button>
</form>`;
  const admin = cfg.ldap || cfg.oidc ? html`<details><summary>Emergency admin</summary>${adminForm}</details>` : adminForm;
  return document(
    "Sign in",
    html`<div class="stage"><section class="card auth"><h1>Sign in</h1>
${notice ? html`<p class="notice${info ? " info" : ""}">${notice}</p>` : ""}
${ldap}${oidc}${admin}</section></div>`,
  );
}

// The sign-in page, with the form's CSRF token kept (or made) in its own signed cookie.
function show(web: Web, req: FastifyRequest, reply: FastifyReply, status: number, notice?: string): FastifyReply {
  const csrf = web.cookies.signInForm(req.headers.cookie)?.csrf ?? newToken();
  reply.header("set-cookie", web.cookies.issueSignInForm(csrf));
  return web.send(reply, status, page(web, csrf, notice, status < 400));
}

function formOk(web: Web, req: FastifyRequest): boolean {
  const saved = web.cookies.signInForm(req.headers.cookie);
  const sent = web.field(req, "csrf");
  return saved !== undefined && sent !== undefined && sameToken(sent, saved.csrf);
}

// people.json only feeds the member picker and display names: a damaged file never blocks a sign-in.
// A Directory admin is a person and is recorded; the emergency admin is not.
function finish(web: Web, reply: FastifyReply, p: Person, how: string): FastifyReply {
  if (!isEmergencyAdmin(p)) {
    try {
      web.people.record(p, new Date(web.clock()));
    } catch (e) {
      web.log(`people: people.json cannot be written: ${e instanceof Error ? e.name : "error"}`);
    }
  }
  web.log(`signin: ${how}: ${p.uid} signed in${p.admin && !isEmergencyAdmin(p) ? " as an admin" : ""}`);
  // Foundry sessions an earlier person left in this browser go with the sign-in.
  reply.header("set-cookie", [web.cookies.issueSession(p), ...web.tableCookies]);
  return reply.redirect("/", 303);
}

export function signinRoutes(app: FastifyInstance, web: Web): void {
  const expired = "The sign-in form expired. Try again.";

  app.get("/signin", async (req, reply) => {
    if (web.session(req)) return reply.redirect("/");
    return show(web, req, reply, 200, noticeOf(req.query));
  });

  app.post("/signin/ldap", async (req, reply) => {
    const ldap = web.cfg.ldap;
    if (!ldap) return reply.callNotFound();
    if (!formOk(web, req)) return show(web, req, reply, 403, expired);
    const uid = (web.field(req, "uid") ?? "").trim();
    const password = web.field(req, "password") ?? "";
    if (uid.length > MAX_UID) return show(web, req, reply, 401, "Wrong user name or password, or not a member of the group.");
    if (!web.rate.begin(uid, req.ip)) {
      web.log("signin: ldap: too many attempts, refused without asking the directory");
      return show(web, req, reply, 429, "Too many attempts. Wait a few minutes and try again.");
    }
    let p: Person | null;
    try {
      p = await web.auth.ldapSignIn(ldap, { group: web.cfg.group, adminGroups: web.cfg.adminGroups }, uid, password);
    } catch (e) {
      if (!(e instanceof LdapUnavailable)) throw e;
      web.log(`signin: ldap: the directory cannot be reached: ${e.message}`);
      return show(web, req, reply, 503, DIRECTORY_DOWN);
    }
    if (!p) {
      web.log("signin: ldap: refused");
      return show(web, req, reply, 401, "Wrong user name or password, or not a member of the group.");
    }
    web.rate.succeed(uid, req.ip);
    return finish(web, reply, p, "ldap");
  });

  app.post("/signin/admin", async (req, reply) => {
    if (!formOk(web, req)) return show(web, req, reply, 403, expired);
    if (!web.adminRate.begin(req.ip, req.ip)) {
      web.log("signin: admin: too many attempts, refused");
      return show(web, req, reply, 429, "Too many attempts. Wait a few minutes and try again.");
    }
    const p = adminSignIn(web.cfg, "admin", web.field(req, "password") ?? "");
    if (!p) {
      web.log("signin: admin: refused");
      return show(web, req, reply, 401, "Wrong admin password.");
    }
    web.adminRate.succeed(req.ip, req.ip);
    return finish(web, reply, p, "admin");
  });

  app.get("/signin/oidc", async (req, reply) => {
    const oidc = web.cfg.oidc;
    if (!oidc) return reply.callNotFound();
    let started;
    try {
      started = await web.auth.oidcStart(oidc, `${web.base}/signin/oidc/callback`);
    } catch (e) {
      if (!(e instanceof OidcUnavailable)) throw e;
      web.log(`signin: oidc: ${e.message}`);
      return show(web, req, reply, 503, PROVIDER_DOWN);
    }
    reply.header("set-cookie", web.cookies.issueOidc(started));
    return reply.redirect(started.url, 302);
  });

  app.get("/signin/oidc/callback", async (req, reply) => {
    const oidc = web.cfg.oidc;
    if (!oidc) return reply.callNotFound();
    reply.header("set-cookie", web.cookies.clear("oidc"));
    const saved = web.cookies.oidc(req.headers.cookie);
    if (!saved) {
      web.log("signin: oidc: no saved round trip (expired or started elsewhere)");
      return show(web, req, reply, 400, "The sign-in took too long or was started in another window. Try again.");
    }
    // The provider's answer is the query string; the rest is our own address, never the request's Host.
    const q = req.url.indexOf("?");
    const callbackUrl = `${web.base}/signin/oidc/callback${q >= 0 ? req.url.slice(q) : ""}`;
    let claims;
    try {
      claims = await web.auth.oidcFinish(oidc, callbackUrl, { state: saved.state, verifier: saved.verifier, nonce: saved.nonce });
    } catch (e) {
      if (e instanceof OidcUnavailable) {
        web.log(`signin: oidc: ${e.message}`);
        return show(web, req, reply, 503, PROVIDER_DOWN);
      }
      if (!(e instanceof OidcRefused)) throw e;
      web.log(`signin: oidc: ${e.message}`);
      return show(web, req, reply, 400, "The sign-in provider's answer was not accepted. Try again.");
    }
    let p: Person | null;
    try {
      p = await web.auth.admitOidc(web.cfg, claims);
    } catch (e) {
      if (!(e instanceof LdapUnavailable)) throw e;
      web.log(`signin: oidc: the directory cannot be reached: ${e.message}`);
      return show(web, req, reply, 503, DIRECTORY_DOWN);
    }
    if (!p) {
      web.log("signin: oidc: refused, not a member");
      return show(web, req, reply, 403, "You signed in, but you are not a member of the group that may use this portal.");
    }
    return finish(web, reply, p, "oidc");
  });

  // Without a live session there is nothing to protect: clear the cookies and go to the sign-in page.
  // Foundry's sessions on the tables' paths go too.
  app.post("/signout", async (req, reply) => {
    if (!web.session(req)) {
      reply.header("set-cookie", [web.cookies.clear("session"), ...web.tableCookies]);
      return reply.redirect("/signin", 303);
    }
    const s = web.posting(req, reply);
    if (!s) return reply;
    web.log(`signout: ${s.uid}`);
    reply.header("set-cookie", [web.cookies.clear("session"), ...web.tableCookies]);
    return reply.redirect("/signin", 303);
  });
}
