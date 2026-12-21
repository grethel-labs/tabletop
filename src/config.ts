import { readFileSync } from "node:fs";
import { BlockList, isIPv4, isIPv6 } from "node:net";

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
  // Directory groups whose direct members are admins (docs/design-admins.md); empty: only the
  // emergency admin is.
  adminGroups: string[];
  publicUrl: string;
  ldap?: LdapConfig;
  ldapSource?: "tabletop" | "opstend";
  signIn: ("ldap" | "oidc")[];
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

const LDAP_NAMES = ["url", "bind_dn", "bind_password", "user_base", "group_base", "ca"];
const OPSTEND_NAMES = ["URL", "BIND_DN", "TOKEN", "CA_FILE", "BASE_DN"];
const PEM_MARK = "-----BEGIN CERTIFICATE-----";

// An IPv4 or IPv6 address, or one with a /prefix, as net.BlockList takes it. No names, no zones.
export function isAddressOrCidr(entry: string): boolean {
  const m = /^([^/]+)(?:\/(0|[1-9]\d{0,2}))?$/.exec(entry);
  if (!m) return false;
  const [, addr, prefix] = m as unknown as [string, string, string | undefined];
  const type = isIPv4(addr) ? "ipv4" : isIPv6(addr) && !addr.includes("%") ? "ipv6" : undefined;
  if (!type) return false;
  if (prefix === undefined) return true;
  const bits = Number(prefix);
  if (bits > (type === "ipv4" ? 32 : 128)) return false;
  try {
    new BlockList().addSubnet(addr, bits, type);
    return true;
  } catch {
    return false;
  }
}

// The portal's own address: http or https, a host, nothing but "/" after it, no user name.
function isPortalUrl(raw: string): boolean {
  if (!URL.canParse(raw) || /[?#]/.test(raw)) return false;
  const u = new URL(raw);
  return (u.protocol === "http:" || u.protocol === "https:") && u.hostname !== "" && u.username === "" && u.password === "" && u.pathname === "/";
}

// A license key as Foundry compares it: without spaces and dashes, upper case.
export function normalizeKey(key: string): string {
  return key.replace(/[\s-]/g, "").toUpperCase();
}

// Messages name the setting, never its value: ldap_* and the others lower-case without the
// TABLETOP_ prefix, OPSTEND_DIRECTORY_* by their full variable name.
export function loadConfig(
  env: NodeJS.ProcessEnv,
  readFile: (path: string) => string = (p) => readFileSync(p, "utf8"),
): Config {
  const problems: string[] = [];
  const get = (name: string): string | undefined => {
    const v = env[`TABLETOP_${name.toUpperCase()}`]?.trim();
    return v ? v : undefined;
  };
  const opstend = (name: string): string | undefined => {
    const v = env[`OPSTEND_DIRECTORY_${name}`]?.trim();
    return v ? v : undefined;
  };
  const list = (name: string): string[] =>
    (get(name) ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const int = (name: string, fallback: number, min: number, max: number): number => {
    const raw = get(name);
    if (raw === undefined) return fallback;
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || n < min || n > max) {
      problems.push(`${name} must be a whole number from ${min} to ${max}`);
      return fallback;
    }
    return n;
  };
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

  // Reads a PEM certificate from text or a file; `label` names the setting in messages.
  const pem = (label: string, text: string | undefined, path: string | undefined): string | undefined => {
    let content = text;
    if (content === undefined && path !== undefined) {
      try {
        content = readFile(path);
      } catch {
        problems.push(`${label} cannot be read`);
        return undefined;
      }
    }
    if (content === undefined || !content.includes(PEM_MARK)) {
      problems.push(`${label} must hold a PEM certificate`);
      return undefined;
    }
    return content;
  };

  const tabletopSet = LDAP_NAMES.some((n) => get(`ldap_${n}`) !== undefined);
  const opstendSet = OPSTEND_NAMES.some((n) => opstend(n) !== undefined);
  let ldap: LdapConfig | undefined;
  let ldapSource: Config["ldapSource"];
  if (tabletopSet && opstendSet) {
    problems.push("ldap_* and OPSTEND_DIRECTORY_* are both set; use one");
  } else if (tabletopSet) {
    ldapSource = "tabletop";
    const l = group("ldap", LDAP_NAMES.filter((n) => n !== "ca").concat("ca"));
    if (l) {
      if (!l.url!.startsWith("ldaps://")) problems.push("ldap_url must start with ldaps://");
      const raw = l.ca!;
      // PEM text is kept as given (get() trims it); anything else is a path.
      const ca = raw.startsWith("-----BEGIN") ? pem("ldap_ca", env.TABLETOP_LDAP_CA, undefined) : pem("ldap_ca", undefined, raw);
      if (ca) {
        ldap = { url: l.url!, ca, bindDn: l.bind_dn!, bindPassword: l.bind_password!, userBase: l.user_base!, groupBase: l.group_base! };
      }
    }
  } else if (opstendSet) {
    ldapSource = "opstend";
    const missing = OPSTEND_NAMES.filter((n) => opstend(n) === undefined);
    for (const n of missing) problems.push(`OPSTEND_DIRECTORY_${n} is required when other OPSTEND_DIRECTORY settings are set`);
    if (missing.length === 0) {
      const url = opstend("URL")!;
      if (!url.startsWith("ldaps://")) problems.push("OPSTEND_DIRECTORY_URL must start with ldaps://");
      const ca = pem("OPSTEND_DIRECTORY_CA_FILE", undefined, opstend("CA_FILE"));
      const base = opstend("BASE_DN")!;
      if (ca) {
        ldap = {
          url,
          ca,
          bindDn: opstend("BIND_DN")!,
          bindPassword: opstend("TOKEN")!,
          userBase: `cn=users,cn=accounts,${base}`,
          groupBase: `cn=groups,cn=accounts,${base}`,
        };
      }
    }
  }

  const o = group("oidc", ["issuer", "client_id", "client_secret"]);
  const publicUrl = get("public_url");
  if (o && publicUrl === undefined) problems.push("public_url is required when OIDC is set");
  if (publicUrl !== undefined && !isPortalUrl(publicUrl)) {
    problems.push("public_url must be the portal's http or https address, without a path, query or user name");
  }
  const foundryVersion = get("foundry_version") ?? "14.371";
  if (!/^\d+\.\d+$/.test(foundryVersion)) problems.push("foundry_version must be a generation and a build, both whole numbers, joined by a dot");

  // A key listed twice is not a ConfigError (design I2: a key never exits 2); the later table
  // stays off (license state duplicate-key).
  const licenseKeys = list("license_keys");

  // Unset: the default; set, even to nothing, as given.
  const adminGroups = env.TABLETOP_ADMIN_GROUPS === undefined ? ["opstend-admins"] : [...new Set(list("admin_groups"))];

  const trustedProxies = list("trusted_proxies");
  if (!trustedProxies.every(isAddressOrCidr)) problems.push("trusted_proxies must list IP addresses or CIDR ranges, separated by commas");

  const port = int("port", 8080, 1, 65535);
  const membershipRefreshMinutes = int("membership_refresh_minutes", 15, 1, 1440);
  const dataDir = get("data_dir") ?? "/data";

  if (problems.length > 0) throw new ConfigError(problems.join("; "));

  return {
    dataDir,
    cacheDir: get("cache_dir") ?? `${dataDir}/cache`,
    port,
    foundryVersion,
    foundryUsername: get("foundry_username"),
    foundryPassword: get("foundry_password"),
    licenseKeys,
    group: get("group") ?? "tabletop",
    adminGroups,
    publicUrl: publicUrl ?? `http://localhost:${port}`,
    ldap,
    ldapSource,
    signIn: [...(ldap ? (["ldap"] as const) : []), ...(o ? (["oidc"] as const) : [])],
    oidc: o && { issuer: o.issuer!, clientId: o.client_id!, clientSecret: o.client_secret! },
    adminPassword,
    portalKey,
    trustedProxies,
    membershipRefreshMinutes,
    dnd5e: DND5E,
  };
}
