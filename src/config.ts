export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export interface LdapConfig {
  url: string;
  ca: string;
  bindDn: string;
  bindPassword: string;
  userBase: string;
  groupBase: string;
}

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
}

export interface Config {
  dataDir: string;
  cacheDir: string;
  port: number;
  foundryVersion: string;
  foundryUsername?: string;
  foundryPassword?: string;
  licenseKeys: string[];
  group: string;
  publicUrl: string;
  ldap?: LdapConfig;
  oidc?: OidcConfig;
  adminPassword: string;
  portalKey: string;
  trustedProxies: string[];
  membershipRefreshMinutes: number;
  dnd5e: { tag: string; sha256: string; size: number };
}

const DND5E = {
  tag: "release-6.1.2",
  sha256: "fd92fd8a4a74faf8ced20e0e419be056d8f73c96463a242c2db7ad1257ce8348",
  size: 109027068,
};

const MIN_SECRET = 16;

// Messages name the setting (lower-case, without the TABLETOP_ prefix), never its value.
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const get = (name: string): string | undefined => {
    const v = env[`TABLETOP_${name.toUpperCase()}`]?.trim();
    return v ? v : undefined;
  };
  const list = (name: string): string[] =>
    (get(name) ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const int = (name: string, fallback: number, min: number, max: number): number => {
    const raw = get(name);
    if (raw === undefined) return fallback;
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || n < min || n > max) {
      throw new ConfigError(`${name} must be a whole number from ${min} to ${max}`);
    }
    return n;
  };

  const problems: string[] = [];
  const secret = (name: string): string => {
    const v = get(name);
    if (v === undefined) problems.push(`${name} is required`);
    else if (v.length < MIN_SECRET) problems.push(`${name} must be at least ${MIN_SECRET} characters`);
    return v ?? "";
  };
  const adminPassword = secret("admin_password");
  const portalKey = secret("portal_key");

  const group = (prefix: string, names: string[]): Record<string, string> | undefined => {
    const present = names.filter((n) => get(`${prefix}_${n}`) !== undefined);
    if (present.length === 0) return undefined;
    const missing = names.filter((n) => get(`${prefix}_${n}`) === undefined);
    for (const n of missing) problems.push(`${prefix}_${n} is required when other ${prefix} settings are set`);
    if (missing.length > 0) return undefined;
    return Object.fromEntries(names.map((n) => [n, get(`${prefix}_${n}`)!]));
  };

  const l = group("ldap", ["url", "bind_dn", "bind_password", "user_base", "group_base"]);
  const o = group("oidc", ["issuer", "client_id", "client_secret"]);
  const ldapPartial = ["url", "bind_dn", "bind_password", "user_base", "group_base"].some((n) => get(`ldap_${n}`));
  const oidcPartial = ["issuer", "client_id", "client_secret"].some((n) => get(`oidc_${n}`));
  if (!ldapPartial && !oidcPartial) {
    problems.push("set ldap_url or oidc_issuer (with their other settings): the portal needs a sign-in method besides the admin");
  }

  const port = int("port", 8080, 1, 65535);
  const membershipRefreshMinutes = int("membership_refresh_minutes", 15, 1, 1440);
  const dataDir = get("data_dir") ?? "/data";

  if (problems.length > 0) throw new ConfigError(problems.join("; "));

  return {
    dataDir,
    cacheDir: get("cache_dir") ?? `${dataDir}/cache`,
    port,
    foundryVersion: get("foundry_version") ?? "14.371",
    foundryUsername: get("foundry_username"),
    foundryPassword: get("foundry_password"),
    licenseKeys: list("license_keys"),
    group: get("group") ?? "tabletop",
    publicUrl: get("public_url") ?? `http://localhost:${port}`,
    ldap: l && {
      url: l.url!,
      ca: get("ldap_ca") ?? "",
      bindDn: l.bind_dn!,
      bindPassword: l.bind_password!,
      userBase: l.user_base!,
      groupBase: l.group_base!,
    },
    oidc: o && { issuer: o.issuer!, clientId: o.client_id!, clientSecret: o.client_secret! },
    adminPassword,
    portalKey,
    trustedProxies: list("trusted_proxies"),
    membershipRefreshMinutes,
    dnd5e: DND5E,
  };
}
