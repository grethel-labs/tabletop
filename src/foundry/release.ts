import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { resolve } from "node:path";
import type { Config } from "../config.ts";
import type { Layout } from "../layout.ts";
import { DownloadError, download, hasUserinfo, safeMessage, type FetchImpl } from "./download.ts";
import { ZipError, unpackZip } from "./zip.ts";

// The Foundry release: downloaded with the owner's foundryvtt.com account, checked, and
// unpacked to <cache>/foundry-<version>/. Errors name settings and hosts, never the
// username, the password, a page from the site or the signed download link.

const SITE = "https://foundryvtt.com";
const SITE_HOST = "foundryvtt.com";
const ZIP_HOST = "r2.foundryvtt.com";

export type ReleaseSettings = Pick<Config, "foundryVersion" | "foundryUsername" | "foundryPassword">;

export interface Release {
  dir: string;
  build: string;
}

// signin: the account sign-in failed or is not set up (main offers the zip upload).
// download: the site or the zip host did not deliver. zip: the zip failed a check.
export class ReleaseError extends Error {
  constructor(
    readonly kind: "signin" | "download" | "zip",
    message: string,
  ) {
    super(message);
    this.name = "ReleaseError";
  }
}

function parseVersion(version: string): { generation: number; build: number } {
  const m = /^(\d+)\.(\d+)$/.exec(version);
  if (!m) throw new ReleaseError("zip", `foundry_version ${JSON.stringify(version)} is not <generation>.<build>`);
  return { generation: Number(m[1]), build: Number(m[2]) };
}

export function releaseDir(layout: Layout, version: string): string {
  return resolve(layout.cache, `foundry-${version}`);
}

export function releaseZip(layout: Layout, version: string): string {
  return resolve(layout.cache, "downloads", `FoundryVTT-Node-${version}.zip`);
}

// The version a folder holds per its package.json, or undefined if it holds no release.
function versionIn(dir: string): string | undefined {
  if (!existsSync(resolve(dir, "main.js"))) return undefined;
  try {
    const release = JSON.parse(readFileSync(resolve(dir, "package.json"), "utf8"))?.release;
    if (release?.generation === undefined || release?.build === undefined) return undefined;
    return `${release.generation}.${release.build}`;
  } catch {
    return undefined;
  }
}

export async function ensureRelease(cfg: ReleaseSettings, layout: Layout, fetchImpl: FetchImpl = fetch): Promise<Release> {
  const version = cfg.foundryVersion;
  const { build } = parseVersion(version);
  const dir = releaseDir(layout, version);
  if (versionIn(dir) === version) return { dir, build: version };

  if (!cfg.foundryUsername || !cfg.foundryPassword) {
    throw new ReleaseError("signin", "foundry_username and foundry_password are not set, so the Foundry release cannot be downloaded: upload the zip instead");
  }
  const zip = releaseZip(layout, version);
  mkdirSync(resolve(layout.cache, "downloads"), { recursive: true });
  try {
    const session = new SiteSession(fetchImpl);
    await session.signIn(cfg.foundryUsername, cfg.foundryPassword);
    const link = await session.downloadLink(build, version);
    await download(link, zip, fetchImpl, { redirectHosts: [ZIP_HOST] });
  } catch (err) {
    if (err instanceof ReleaseError) throw err;
    if (err instanceof DownloadError) throw new ReleaseError("download", `the Foundry ${version} download failed: ${err.message}`);
    // Network errors from fetch carry no request data; keep only their message.
    throw new ReleaseError("download", `could not reach ${SITE_HOST} or ${ZIP_HOST}: ${safeMessage(err)}`);
  }
  return installReleaseZip(zip, version, layout);
}

// Checks a release zip (safe names; main.js and package.json at the top; the expected
// version) and puts it in place of <cache>/foundry-<version>/. Used for downloads and for
// the admin's upload. A zip that fails leaves the folder as it was.
export async function installReleaseZip(zipPath: string, version: string, layout: Layout): Promise<Release> {
  parseVersion(version);
  const dir = releaseDir(layout, version);
  const tmp = `${dir}-unpack-${randomBytes(4).toString("hex")}`;
  try {
    try {
      await unpackZip(zipPath, tmp);
    } catch (err) {
      if (err instanceof ZipError) throw new ReleaseError("zip", `the Foundry zip was refused: ${err.message}`);
      throw err;
    }
    if (!existsSync(resolve(tmp, "main.js")) || !existsSync(resolve(tmp, "package.json"))) {
      throw new ReleaseError("zip", "the Foundry zip was refused: it has no main.js and package.json at the top");
    }
    const found = versionIn(tmp);
    if (found !== version) {
      throw new ReleaseError("zip", `the Foundry zip was refused: it holds ${found ?? "an unknown version"}, not ${version}`);
    }
    await rm(dir, { recursive: true, force: true });
    await rename(tmp, dir);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
  return { dir, build: version };
}

// A foundryvtt.com session: the cookies the site sets, sent back only to foundryvtt.com.
class SiteSession {
  private readonly cookies = new Map<string, string>();

  constructor(private readonly fetchImpl: FetchImpl) {}

  async signIn(username: string, password: string): Promise<void> {
    const page = await this.get("/");
    if (!page.ok) throw new ReleaseError("signin", `the ${SITE_HOST} sign-in page answered HTTP ${page.status}: upload the zip instead`);
    const token = csrfField(await page.text());
    if (!token || !this.cookies.has("csrftoken")) {
      throw new ReleaseError("signin", `the ${SITE_HOST} sign-in page had no CSRF token (the site may have changed): upload the zip instead`);
    }
    this.cookies.delete("sessionid");
    const res = await this.request("/auth/login/", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", referer: `${SITE}/` },
      body: new URLSearchParams({ csrfmiddlewaretoken: token, username, password, next: "/" }).toString(),
    });
    await res.body?.cancel();
    // Django answers a good sign-in with a redirect and a session cookie, a bad one with
    // the form again (200).
    if (res.status < 300 || res.status >= 400 || !this.cookies.get("sessionid")) {
      throw new ReleaseError("signin", `the ${SITE_HOST} account sign-in was refused (HTTP ${res.status}): check foundry_username and foundry_password, or upload the zip instead`);
    }
  }

  async downloadLink(build: number, version: string): Promise<string> {
    const query = new URLSearchParams({ build: String(build), platform: "node", response_type: "json" });
    const res = await this.request(`/releases/download?${query}`, { method: "GET" });
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new ReleaseError("download", `${SITE_HOST} did not offer Foundry ${version} for download (HTTP ${res.status})`);
    }
    let url: URL | undefined;
    try {
      const body = (await res.json()) as { url?: unknown };
      if (typeof body.url === "string") url = new URL(body.url);
    } catch {
      // handled below
    }
    if (!url) throw new ReleaseError("download", `${SITE_HOST} answered the Foundry ${version} download without a link`);
    if (hasUserinfo(url)) {
      throw new ReleaseError("download", `the Foundry ${version} download link has credentials in it, which is not allowed`);
    }
    if (url.protocol !== "https:" || url.host !== ZIP_HOST) {
      throw new ReleaseError("download", `the Foundry ${version} download link is on ${url.host}, not ${ZIP_HOST}`);
    }
    return url.href;
  }

  // GET that follows redirects within foundryvtt.com.
  private async get(path: string): Promise<Response> {
    let url = new URL(path, SITE);
    for (let hop = 0; hop <= 5; hop++) {
      const res = await this.request(url.pathname + url.search, { method: "GET" });
      const location = res.headers.get("location");
      if (res.status < 300 || res.status >= 400 || !location) return res;
      await res.body?.cancel();
      url = new URL(location, url);
      if (url.protocol !== "https:" || url.host !== SITE_HOST || hasUserinfo(url)) {
        throw new ReleaseError("signin", `${SITE_HOST} redirected the sign-in page to ${url.host}: upload the zip instead`);
      }
    }
    throw new ReleaseError("signin", `too many redirects on the ${SITE_HOST} sign-in page: upload the zip instead`);
  }

  private async request(path: string, init: { method: string; headers?: Record<string, string>; body?: string }): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookies.size > 0) headers.set("cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    const res = await this.fetchImpl(new URL(path, SITE).href, { ...init, headers, redirect: "manual" });
    this.take(res);
    return res;
  }

  private take(res: Response): void {
    for (const line of res.headers.getSetCookie()) {
      const [pair = "", ...attributes] = line.split(";");
      const eq = pair.indexOf("=");
      if (eq < 1) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const expired = attributes.some((a) => {
        const [k = "", v = ""] = a.split("=").map((s) => s.trim());
        if (k.toLowerCase() === "max-age") return Number(v) <= 0;
        if (k.toLowerCase() === "expires") return Date.parse(v) <= Date.now();
        return false;
      });
      if (expired || value === "" || value === '""') this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }
}

// The value of the csrfmiddlewaretoken input, whatever the attribute order.
function csrfField(html: string): string | undefined {
  for (const tag of html.match(/<input\b[^>]*>/gi) ?? []) {
    if (!/\bname\s*=\s*["']csrfmiddlewaretoken["']/i.test(tag)) continue;
    const value = /\bvalue\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    if (value) return value;
  }
  return undefined;
}
