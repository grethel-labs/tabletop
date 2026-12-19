import { randomBytes } from "node:crypto";

// A fake of the hosts the portal downloads from, served through an injected fetch: no
// sockets and no real network. Any host it does not imitate fails like an unreachable one.
//
// foundryvtt.com imitates the account flow the community Foundry images use:
//   GET /  (or /auth/login/)  sets a `csrftoken` cookie, has a `csrfmiddlewaretoken` field
//   POST /auth/login/         needs both tokens and a foundryvtt.com Referer; on success a
//                             302 with a `sessionid` cookie, else 200 with the form again
//   GET /releases/download?build=<b>&platform=node&response_type=json
//                             needs the session; returns {url} on r2.foundryvtt.com
// r2.foundryvtt.com serves the zip at that signed URL for 5 minutes.
// GitHub hosts serve whatever the test puts into `assets` (bytes or a redirect).

export interface SeenRequest {
  method: string;
  url: string;
  cookie: string | null;
  referer: string | null;
}

export type Asset = Buffer | { redirect: string } | { json: unknown };

export interface FakeSiteOptions {
  username: string;
  password: string;
  releases?: Record<string, Buffer>; // "14.371" -> zip
  downloadUrlHost?: string; // to test a link that is not on r2.foundryvtt.com
  downloadUrlUserinfo?: string; // "user:password", to test a link with credentials in it
  now?: () => number;
}

const LINK_LIFETIME_MS = 5 * 60 * 1000;

export class FakeSite {
  readonly requests: SeenRequest[] = [];
  readonly assets = new Map<string, Asset>(); // full URL without query -> asset
  private readonly csrf = new Map<string, string>(); // form token -> cookie token
  private readonly sessions = new Set<string>();
  private readonly links = new Map<string, { version: string; issued: number }>();
  private readonly now: () => number;

  constructor(private readonly opts: FakeSiteOptions) {
    this.now = opts.now ?? Date.now;
  }

  readonly fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    // Logged before the Request is built: Node refuses URLs with userinfo, and tests
    // must see that such a URL was never even tried.
    const headers = new Headers(input instanceof Request ? input.headers : init.headers);
    this.requests.push({
      method: (input instanceof Request ? input.method : init.method) ?? "GET",
      url: input instanceof Request ? input.url : String(input),
      cookie: headers.get("cookie"),
      referer: headers.get("referer"),
    });
    const request = new Request(input, init);
    const url = new URL(request.url);
    switch (url.host) {
      case "foundryvtt.com":
        return this.site(request, url);
      case "r2.foundryvtt.com":
        return this.r2(url);
      case "github.com":
      case "raw.githubusercontent.com":
      case "release-assets.githubusercontent.com":
      case "objects.githubusercontent.com":
      case "evil.example":
        return this.asset(url);
      default:
        throw new TypeError("fetch failed");
    }
  };

  private async site(request: Request, url: URL): Promise<Response> {
    const cookies = parseCookies(request.headers.get("cookie"));
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/auth/login/")) {
      return this.loginPage(cookies, "");
    }
    if (request.method === "POST" && url.pathname === "/auth/login/") {
      const form = new URLSearchParams(await request.text());
      const formToken = form.get("csrfmiddlewaretoken") ?? "";
      const referer = request.headers.get("referer") ?? "";
      if (!cookies.csrftoken || this.csrf.get(formToken) !== cookies.csrftoken || !referer.startsWith("https://foundryvtt.com/")) {
        return new Response("<h1>Forbidden (403)</h1><p>CSRF verification failed.</p>", { status: 403 });
      }
      if (form.get("username") !== this.opts.username || form.get("password") !== this.opts.password) {
        // Like Django: the form again, with the username filled in.
        return this.loginPage(cookies, `<p class="error">Please enter a correct username and password.</p>` +
          `<input name="username" value="${form.get("username") ?? ""}">`);
      }
      const session = token();
      this.sessions.add(session);
      const headers = new Headers({ location: form.get("next") ?? "/" });
      headers.append("set-cookie", `csrftoken=${token()}; Max-Age=31449600; Path=/; SameSite=Lax; Secure`);
      headers.append("set-cookie", `sessionid=${session}; HttpOnly; Max-Age=1209600; Path=/; SameSite=Lax; Secure`);
      return new Response(null, { status: 302, headers });
    }
    if (request.method === "GET" && url.pathname === "/releases/download") {
      if (!cookies.sessionid || !this.sessions.has(cookies.sessionid)) {
        return new Response(null, {
          status: 302,
          headers: { location: `/auth/login/?next=${encodeURIComponent(url.pathname + url.search)}` },
        });
      }
      const build = url.searchParams.get("build");
      const version = Object.keys(this.opts.releases ?? {}).find((v) => v.split(".")[1] === build);
      if (!version || url.searchParams.get("platform") !== "node" || url.searchParams.get("response_type") !== "json") {
        return new Response("Not found", { status: 404 });
      }
      const verify = token();
      this.links.set(verify, { version, issued: this.now() });
      const userinfo = this.opts.downloadUrlUserinfo ? `${this.opts.downloadUrlUserinfo}@` : "";
      const host = userinfo + (this.opts.downloadUrlHost ?? "r2.foundryvtt.com");
      return Response.json({
        url: `https://${host}/releases/${version}/FoundryVTT-Node-${version}.zip?verify=${verify}`,
      });
    }
    return new Response("Not found", { status: 404 });
  }

  private loginPage(cookies: Record<string, string>, extra: string): Response {
    const cookieToken = cookies.csrftoken ?? token();
    const formToken = token(); // Django masks the token, so the field differs from the cookie
    this.csrf.set(formToken, cookieToken);
    const html = `<!DOCTYPE html><html><body>
<form class="login" method="post" action="/auth/login/">
<input type="hidden" name="csrfmiddlewaretoken" value="${formToken}">
<input type="text" name="username"><input type="password" name="password">
<input type="hidden" name="next" value="/">${extra}
</form></body></html>`;
    const headers = new Headers({ "content-type": "text/html; charset=utf-8" });
    if (!cookies.csrftoken) headers.append("set-cookie", `csrftoken=${cookieToken}; Max-Age=31449600; Path=/; SameSite=Lax; Secure`);
    return new Response(html, { status: 200, headers });
  }

  private r2(url: URL): Response {
    const link = this.links.get(url.searchParams.get("verify") ?? "");
    const zip = link && this.opts.releases?.[link.version];
    if (!link || !zip || this.now() - link.issued > LINK_LIFETIME_MS || !url.pathname.endsWith(`FoundryVTT-Node-${link.version}.zip`)) {
      return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
    }
    return new Response(new Uint8Array(zip), { headers: { "content-length": String(zip.length) } });
  }

  private asset(url: URL): Response {
    const asset = this.assets.get(url.origin + url.pathname);
    if (!asset) return new Response("Not Found", { status: 404 });
    if (Buffer.isBuffer(asset)) return new Response(new Uint8Array(asset));
    if ("redirect" in asset) return new Response(null, { status: 302, headers: { location: asset.redirect } });
    return Response.json(asset.json);
  }
}

function token(): string {
  return randomBytes(16).toString("hex");
}

function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
