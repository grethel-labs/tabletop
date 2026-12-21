// The outbound proxy (design I5, egress allowlist). OpsTend runs the portal with HTTP_PROXY,
// HTTPS_PROXY (and their lower-case names) pointing at its egress proxy, and NO_PROXY. Node's
// fetch ignores them unless told, so the portal sets a proxy-aware global dispatcher: every
// fetch, the release and package downloads and openid-client's included, then goes through the
// proxy, NO_PROXY excepted. Without the variables nothing changes. Foundry's process gets the
// same variables and NODE_USE_ENV_PROXY=1, with which Node 24 proxies fetch and the http(s)
// global agents. A proxy URL may carry a user and password: it is never logged.
import { EnvHttpProxyAgent, setGlobalDispatcher } from "undici";

const NAMES = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy"] as const;

const value = (env: NodeJS.ProcessEnv, upper: string): string | undefined => {
  const v = (env[upper] ?? env[upper.toLowerCase()])?.trim();
  return v ? v : undefined;
};

const proxied = (env: NodeJS.ProcessEnv): boolean => value(env, "HTTPS_PROXY") !== undefined || value(env, "HTTP_PROXY") !== undefined;

// Sets the proxy dispatcher when HTTPS_PROXY or HTTP_PROXY is set: "proxy". "none": neither is
// set. "invalid": one is not an http(s) URL; nothing is set (a bad proxy never stops the portal;
// the downloads then fail and say so on the admin page).
export function useEnvProxy(env: NodeJS.ProcessEnv = process.env): "proxy" | "none" | "invalid" {
  if (!proxied(env)) return "none";
  const httpsProxy = value(env, "HTTPS_PROXY");
  const httpProxy = value(env, "HTTP_PROXY");
  const noProxy = value(env, "NO_PROXY");
  const usable = (u: string | undefined) => u === undefined || (URL.canParse(u) && ["http:", "https:"].includes(new URL(u).protocol));
  if (!usable(httpsProxy) || !usable(httpProxy)) return "invalid";
  setGlobalDispatcher(
    new EnvHttpProxyAgent({
      ...(httpProxy && { httpProxy }),
      ...(httpsProxy && { httpsProxy }),
      // An empty string, not undefined: undefined would make undici read process.env itself.
      noProxy: noProxy ?? "",
      // Plain http as an ordinary proxy request, not a tunnel: a proxy such as squid allows
      // CONNECT only to port 443. https still goes through CONNECT.
      proxyTunnel: false,
    }),
  );
  return "proxy";
}

// The proxy variables for Foundry's process: those set, as they are set, and NODE_USE_ENV_PROXY=1
// when a proxy is set and the variable is not set already.
export function childProxyEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of NAMES) {
    const v = env[name];
    if (v !== undefined && v.trim() !== "") out[name] = v;
  }
  if (proxied(env) && env.NODE_USE_ENV_PROXY === undefined) out.NODE_USE_ENV_PROXY = "1";
  return out;
}
