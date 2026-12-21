// Signed cookies: the portal session, the sign-in form's CSRF token and the OIDC round trip.
// A value is base64url(JSON) "." base64url(HMAC-SHA256), each kind under its own key
// HKDF(portalKey, kind). The emergency admin's session has its own key, salted with a hash of the
// admin password: a new admin password ends every emergency admin session. A person's session,
// a Directory admin's included, is under the session key; the refresh ends it when they leave. Nothing in them is secret from the
// browser; they only cannot be forged.
import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { isReservedUid } from "../auth/admin.ts";
import { EMERGENCY_UID, type Person } from "../rules.ts";

export const SESSION_MS = 12 * 3600_000;
export const SIGNIN_FORM_MS = 3600_000;
export const OIDC_MS = 10 * 60_000;

export interface Session extends Person {
  exp: number;
  csrf: string;
  // When the session was issued (ms); 0 for a cookie from before sessions carried it.
  iat: number;
}

export interface SignInForm {
  csrf: string;
  exp: number;
}

export interface OidcRound {
  state: string;
  verifier: string;
  nonce: string;
  exp: number;
}

// "admin": a session whose person is the emergency admin, in the same cookie as "session".
// "session": a person's, admin (from a Directory group) or not.
type Kind = "session" | "admin" | "signin" | "oidc";

interface CookieSpec {
  name: string;
  path: string;
  maxAgeMs: number;
}

const COOKIES: Record<Kind, CookieSpec> = {
  session: { name: "tt", path: "/", maxAgeMs: SESSION_MS },
  admin: { name: "tt", path: "/", maxAgeMs: SESSION_MS },
  signin: { name: "tt_form", path: "/signin", maxAgeMs: SIGNIN_FORM_MS },
  oidc: { name: "tt_oidc", path: "/signin/oidc", maxAgeMs: OIDC_MS },
};

// The names of the portal's own cookies; the /play proxy never passes them on to a table.
export const PORTAL_COOKIES: readonly string[] = [...new Set(Object.values(COOKIES).map((c) => c.name))];

export const newToken = (): string => randomBytes(24).toString("base64url");

// Equal-length compare; different lengths are simply unequal.
export function sameToken(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function cookieValues(header: string | undefined, name: string): string[] {
  const out: string[] = [];
  for (const part of (header ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) out.push(part.slice(eq + 1).trim());
  }
  return out;
}

const isStr = (v: unknown): v is string => typeof v === "string" && v !== "";
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

const isSession = (v: Record<string, unknown>): boolean =>
  isStr(v.uid) && isStr(v.name) && typeof v.admin === "boolean" && isStr(v.csrf) && isNum(v.exp) && (v.iat === undefined || isNum(v.iat));

// A person's session under the session key, never for a reserved uid; the emergency admin's only
// under the admin key.
const VALID: Record<Kind, (v: Record<string, unknown>) => boolean> = {
  session: (v) => isSession(v) && !isReservedUid(v.uid as string),
  admin: (v) => isSession(v) && v.admin === true && v.uid === EMERGENCY_UID,
  signin: (v) => isStr(v.csrf) && isNum(v.exp),
  oidc: (v) => isStr(v.state) && isStr(v.verifier) && isStr(v.nonce) && isNum(v.exp),
};

export class Cookies {
  private readonly keys: Record<Kind, Buffer>;

  constructor(
    portalKey: string,
    private readonly secure: boolean,
    private readonly now: () => number,
    adminPassword: string,
  ) {
    const key = (info: string, salt = "") => Buffer.from(hkdfSync("sha256", portalKey, salt, info, 32));
    const admin = key("admin-session", createHash("sha256").update(adminPassword).digest("hex"));
    this.keys = { session: key("session"), admin, signin: key("signin"), oidc: key("oidc") };
  }

  private mac(kind: Kind, payload: string): string {
    return createHmac("sha256", this.keys[kind]).update(payload).digest("base64url");
  }

  private seal(kind: Kind, value: object): string {
    const payload = Buffer.from(JSON.stringify(value)).toString("base64url");
    return `${payload}.${this.mac(kind, payload)}`;
  }

  private open(kind: Kind, sealed: string): Record<string, unknown> | undefined {
    const dot = sealed.indexOf(".");
    if (dot < 0) return undefined;
    const payload = sealed.slice(0, dot);
    if (!sameToken(sealed.slice(dot + 1), this.mac(kind, payload))) return undefined;
    try {
      const v: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
      if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
      const r = v as Record<string, unknown>;
      return VALID[kind](r) && (r.exp as number) > this.now() ? r : undefined;
    } catch {
      return undefined;
    }
  }

  // The first cookie of that name that is genuine and not expired.
  private read(kind: Kind, header: string | undefined): Record<string, unknown> | undefined {
    for (const v of cookieValues(header, COOKIES[kind].name)) {
      const r = this.open(kind, v);
      if (r) return r;
    }
    return undefined;
  }

  private line(kind: Kind, value: string, maxAgeS: number): string {
    const c = COOKIES[kind];
    return `${c.name}=${value}; Path=${c.path}; Max-Age=${maxAgeS}; HttpOnly; SameSite=Lax${this.secure ? "; Secure" : ""}`;
  }

  private issue(kind: Kind, value: Record<string, unknown>): string {
    const c = COOKIES[kind];
    return this.line(kind, this.seal(kind, { ...value, exp: this.now() + c.maxAgeMs }), Math.floor(c.maxAgeMs / 1000));
  }

  clear(kind: Kind): string {
    return this.line(kind, "", 0);
  }

  session(header: string | undefined): Session | undefined {
    const r = this.read("session", header) ?? this.read("admin", header);
    if (!r) return undefined;
    return { uid: r.uid as string, name: r.name as string, admin: r.admin as boolean, csrf: r.csrf as string, exp: r.exp as number, iat: (r.iat as number | undefined) ?? 0 };
  }

  issueSession(p: Person): string {
    return this.issue(p.admin && p.uid === EMERGENCY_UID ? "admin" : "session", { uid: p.uid, name: p.name, admin: p.admin, csrf: newToken(), iat: this.now() });
  }

  signInForm(header: string | undefined): SignInForm | undefined {
    const r = this.read("signin", header);
    return r && { csrf: r.csrf as string, exp: r.exp as number };
  }

  issueSignInForm(csrf: string): string {
    return this.issue("signin", { csrf });
  }

  oidc(header: string | undefined): OidcRound | undefined {
    const r = this.read("oidc", header);
    return r && { state: r.state as string, verifier: r.verifier as string, nonce: r.nonce as string, exp: r.exp as number };
  }

  issueOidc(saved: { state: string; verifier: string; nonce: string }): string {
    return this.issue("oidc", { state: saved.state, verifier: saved.verifier, nonce: saved.nonce });
  }
}
