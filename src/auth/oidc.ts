// OIDC sign-in: authorization code with PKCE S256, state and nonce, ID token RS256 or ES256 only.
// oidcFinish only proves who signed in; admitOidc decides whether that person may use the portal.
import * as client from "openid-client";
import type { Config, OidcConfig } from "../config.ts";
import type { Person } from "../rules.ts";
import { isReservedUid } from "./admin.ts";
import { ldapAccess } from "./ldap.ts";

// The callback is not acceptable: sign nobody in.
export class OidcRefused extends Error {}
// The provider could not be reached or is not the issuer we were given: the web layer answers 503.
export class OidcUnavailable extends Error {}

export interface OidcSaved {
  state: string;
  verifier: string;
  nonce: string;
}
export interface OidcClaims {
  uid: string;
  name: string;
  groups?: string[];
}
// `insecure` allows an http issuer and `fetch` replaces the HTTP client; tests set them,
// production code never does.
export interface OidcOptions {
  insecure?: boolean;
  fetch?: typeof fetch;
}

const SCOPE = "openid profile email";
const ALGS = ["RS256", "ES256"];
const DISCOVERY_TTL_MS = 5 * 60_000;

// What an error says without its body: names and oauth4webapi's own codes (invalid_grant,
// OAUTH_JWT_UNEXPECTED_ALG ...), never a token, code or secret.
function describe(e: unknown): string {
  if (!(e instanceof Error)) return "error";
  const x = e as Error & { code?: unknown; error?: unknown };
  return [e.name, x.code, x.error].filter((v): v is string => typeof v === "string" && v !== "").join(" ");
}

// Only successful discoveries are kept, per issuer and per `insecure`, for a few minutes.
const discovered = new Map<string, { meta: client.ServerMetadata; until: number }>();

// The ID token must be signed RS256 or ES256, whatever the provider advertises; openid-client
// refuses every other algorithm (HS256, none) and, with non-repudiation checks on, verifies the
// signature against the provider's keys.
async function discover(cfg: OidcConfig, o?: OidcOptions): Promise<client.Configuration> {
  const execute = o?.insecure ? [client.allowInsecureRequests] : [];
  const key = `${o?.insecure ? "insecure " : ""}${cfg.issuer}`;
  let meta = discovered.get(key);
  if (!meta || meta.until < Date.now()) {
    try {
      const found = await client.discovery(new URL(cfg.issuer), cfg.clientId, cfg.clientSecret, undefined, { execute });
      meta = { meta: found.serverMetadata(), until: Date.now() + DISCOVERY_TTL_MS };
    } catch (e) {
      throw new OidcUnavailable(`the sign-in provider cannot be used: ${describe(e)}`);
    }
    discovered.set(key, meta);
  }
  const config = new client.Configuration(
    meta.meta,
    cfg.clientId,
    // The type says string; oauth4webapi checks `includes` on an array just the same.
    { client_secret: cfg.clientSecret, id_token_signed_response_alg: ALGS as unknown as string },
    client.ClientSecretBasic(cfg.clientSecret),
  );
  for (const e of execute) e(config);
  client.enableNonRepudiationChecks(config);
  if (o?.fetch) config[client.customFetch] = o.fetch;
  return config;
}

export async function oidcStart(
  cfg: OidcConfig,
  redirectUri: string,
  o?: OidcOptions,
): Promise<OidcSaved & { url: string }> {
  const config = await discover(cfg, o);
  const verifier = client.randomPKCECodeVerifier();
  const state = client.randomState();
  const nonce = client.randomNonce();
  const url = client.buildAuthorizationUrl(config, {
    redirect_uri: redirectUri,
    scope: SCOPE,
    code_challenge: await client.calculatePKCECodeChallenge(verifier),
    code_challenge_method: "S256",
    state,
    nonce,
  });
  return { url: url.href, state, verifier, nonce };
}

export async function oidcFinish(
  cfg: OidcConfig,
  callbackUrl: string,
  saved: OidcSaved,
  o?: OidcOptions,
): Promise<OidcClaims> {
  const config = await discover(cfg, o);
  let claims;
  try {
    const tokens = await client.authorizationCodeGrant(config, new URL(callbackUrl), {
      pkceCodeVerifier: saved.verifier,
      expectedState: saved.state,
      expectedNonce: saved.nonce,
      idTokenExpected: true,
    });
    claims = tokens.claims();
  } catch (e) {
    // The provider did not answer at all: not the person's fault.
    if (e instanceof TypeError && !("code" in e)) throw new OidcUnavailable(`the sign-in provider cannot be reached: ${describe(e)}`);
    throw new OidcRefused(`the provider's answer was refused: ${describe(e)}`);
  }
  const uid = claims?.preferred_username;
  if (typeof uid !== "string" || uid.trim() === "") throw new OidcRefused("the token has no preferred_username");
  const name = typeof claims?.name === "string" && claims.name !== "" ? claims.name : uid;
  const groups = Array.isArray(claims?.groups) && claims.groups.every((g) => typeof g === "string")
    ? (claims.groups as string[])
    : undefined;
  return { uid, name, ...(groups && { groups }) };
}

export interface AdmitDeps {
  access: typeof ldapAccess;
}

// Let in: a direct member of the group or of an admin group; an admin: of an admin group
// (docs/design-admins.md). With a Directory it is asked right now (LdapUnavailable propagates).
// Without: the token's `groups` decides, by exact name; no claim admits nobody. Reserved uids
// never get in.
export async function admitOidc(
  cfg: Pick<Config, "group" | "adminGroups" | "ldap">,
  claims: OidcClaims,
  deps: AdmitDeps = { access: ldapAccess },
): Promise<Person | null> {
  const uid = claims.uid.trim();
  if (uid === "" || isReservedUid(uid)) return null;
  const { member, admin } = cfg.ldap
    ? await deps.access(cfg.ldap, { group: cfg.group, adminGroups: cfg.adminGroups }, claims.uid) // exact uid: ldapAccess compares byte for byte
    : {
        member: claims.groups?.includes(cfg.group) ?? false,
        admin: cfg.adminGroups.some((g) => claims.groups?.includes(g) ?? false),
      };
  return member || admin ? { uid: claims.uid, name: claims.name, admin } : null;
}

export function oidcWarnings(cfg: Pick<Config, "ldap">): string[] {
  return cfg.ldap
    ? []
    : ["OIDC without a Directory admits people by the groups claim of the ID token: a provider that sends no groups claim admits nobody."];
}
