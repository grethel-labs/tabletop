// OIDC sign-in: authorization code with PKCE S256, state and nonce, ID token RS256 or ES256 only.
// oidcFinish only proves who signed in; admitOidc decides whether that person may use the portal.
import * as client from "openid-client";
import type { Config, OidcConfig } from "../config.ts";
import type { Person } from "../rules.ts";
import { isReservedUid } from "./admin.ts";
import { ldapIsMember } from "./ldap.ts";

export class OidcRefused extends Error {}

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
// `insecure` allows an http issuer. Tests set it; production code never does.
export interface OidcOptions {
  insecure?: boolean;
}

const SCOPE = "openid profile email";
const ALGS = ["RS256", "ES256"];

// Discovery, then the client's ID token algorithm: RS256 when the provider offers it, else ES256.
// openid-client rejects an ID token signed with any other algorithm, HS256 and `none` included.
async function discover(cfg: OidcConfig, o?: OidcOptions): Promise<client.Configuration> {
  const execute = o?.insecure ? [client.allowInsecureRequests] : [];
  const found = await client.discovery(new URL(cfg.issuer), cfg.clientId, cfg.clientSecret, undefined, { execute });
  const offered = found.serverMetadata().id_token_signing_alg_values_supported ?? [];
  const alg = ALGS.find((a) => offered.includes(a));
  if (!alg) throw new OidcRefused("the provider signs ID tokens with neither RS256 nor ES256");
  const config = new client.Configuration(
    found.serverMetadata(),
    cfg.clientId,
    { client_secret: cfg.clientSecret, id_token_signed_response_alg: alg },
    client.ClientSecretBasic(cfg.clientSecret),
  );
  for (const e of execute) e(config);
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
    // The message names what failed; it never carries a code, token or secret of ours.
    throw new OidcRefused(`the provider's answer was refused: ${e instanceof Error ? e.name : "error"}`);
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
  isMember: typeof ldapIsMember;
}

// With a Directory: a member of the group right now (LdapUnavailable propagates). Without: the
// token's `groups` must contain the group; no claim admits nobody. Reserved uids never get in.
export async function admitOidc(
  cfg: Pick<Config, "group" | "ldap">,
  claims: OidcClaims,
  deps: AdmitDeps = { isMember: ldapIsMember },
): Promise<Person | null> {
  const uid = claims.uid.trim();
  if (uid === "" || isReservedUid(uid)) return null;
  const ok = cfg.ldap
    ? await deps.isMember(cfg.ldap, cfg.group, claims.uid)
    : (claims.groups?.includes(cfg.group) ?? false);
  return ok ? { uid: claims.uid, name: claims.name, admin: false } : null;
}

export function oidcWarnings(cfg: Pick<Config, "ldap">): string[] {
  return cfg.ldap
    ? []
    : ["OIDC without a Directory admits people by the groups claim of the ID token: a provider that sends no groups claim admits nobody."];
}
