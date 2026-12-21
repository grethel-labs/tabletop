// The outbound proxy (design I5, egress allowlist): with HTTP(S)_PROXY set, every request the
// portal makes goes through it, NO_PROXY excepted; without them it connects directly; Foundry's
// process gets the variables. A small proxy here records each request and refuses it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { oidcStart, OidcUnavailable } from "../src/auth/oidc.ts";
import { childProxyEnv, useEnvProxy } from "../src/egress.ts";
import { installDnd5e } from "../src/foundry/packages.ts";
import { ensureRelease } from "../src/foundry/release.ts";
import { ensureLayout } from "../src/layout.ts";

// A proxy that writes down what it was asked for (a CONNECT target, or the URL of a plain
// request) and answers 403 to each.
async function startProxy(): Promise<{ url: string; asked: string[]; close: () => Promise<void> }> {
  const asked: string[] = [];
  const server = net.createServer((socket) => {
    socket.once("data", (chunk) => {
      const [method, target] = chunk.toString("latin1").split(" ");
      asked.push(method === "CONNECT" ? `CONNECT ${target}` : `${method} ${target}`);
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    });
    socket.on("error", () => undefined);
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as net.AddressInfo;
  return { url: `http://127.0.0.1:${port}`, asked, close: () => new Promise((ok) => server.close(() => ok())) };
}

// A plain HTTP server on loopback that answers "direct".
async function startSite(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => res.end("direct"));
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as net.AddressInfo;
  return { url: `http://127.0.0.1:${port}/`, close: () => new Promise((ok) => server.close(() => ok())) };
}

// Runs fn with the global dispatcher as it was before, whatever fn sets.
async function isolated(fn: () => Promise<void>): Promise<void> {
  const before = getGlobalDispatcher();
  try {
    await fn();
  } finally {
    setGlobalDispatcher(before);
  }
}

const layout = () => {
  const root = mkdtempSync(resolve(tmpdir(), "egress-"));
  return ensureLayout(resolve(root, "data"), resolve(root, "cache"));
};

test("the release download goes through the proxy", async () => {
  const proxy = await startProxy();
  await isolated(async () => {
    assert.equal(useEnvProxy({ HTTPS_PROXY: proxy.url }), "proxy");
    await assert.rejects(ensureRelease({ foundryVersion: "14.371", foundryUsername: "account", foundryPassword: "foundry-password-for-tests" }, layout()));
    assert.ok(proxy.asked.includes("CONNECT foundryvtt.com:443"), proxy.asked.join(", "));
  }).finally(proxy.close);
});

test("the dnd5e download goes through the proxy", async () => {
  const proxy = await startProxy();
  await isolated(async () => {
    useEnvProxy({ https_proxy: proxy.url });
    await assert.rejects(installDnd5e(layout(), { tag: "release-6.1.2", sha256: "x", size: 1 }));
    assert.ok(proxy.asked.includes("CONNECT github.com:443"), proxy.asked.join(", "));
  }).finally(proxy.close);
});

test("the OIDC discovery goes through the proxy", async () => {
  const proxy = await startProxy();
  await isolated(async () => {
    useEnvProxy({ HTTPS_PROXY: proxy.url });
    const cfg = { issuer: "https://auth.example.test/application/o/tabletop/", clientId: "tabletop", clientSecret: "oidc-secret-for-tests" };
    await assert.rejects(oidcStart(cfg, "https://tabletop.example.test/signin/oidc/callback"), OidcUnavailable);
    assert.ok(proxy.asked.includes("CONNECT auth.example.test:443"), proxy.asked.join(", "));
  }).finally(proxy.close);
});

test("plain http goes through HTTP_PROXY; a host in NO_PROXY is reached directly", async () => {
  const proxy = await startProxy();
  const site = await startSite();
  await isolated(async () => {
    useEnvProxy({ HTTP_PROXY: proxy.url, HTTPS_PROXY: proxy.url });
    assert.equal((await fetch(site.url)).status, 403, "the request did not reach the proxy");
    assert.deepEqual(proxy.asked, [`GET ${site.url}`]);
  });
  proxy.asked.length = 0;
  await isolated(async () => {
    useEnvProxy({ HTTP_PROXY: proxy.url, HTTPS_PROXY: proxy.url, NO_PROXY: "localhost,127.0.0.1" });
    assert.equal(await (await fetch(site.url)).text(), "direct");
    assert.deepEqual(proxy.asked, []);
  }).finally(async () => {
    await proxy.close();
    await site.close();
  });
});

test("without proxy variables nothing changes: the dispatcher stays, requests go directly", async () => {
  const proxy = await startProxy();
  const site = await startSite();
  await isolated(async () => {
    const before = getGlobalDispatcher();
    for (const env of [{}, { NO_PROXY: "127.0.0.1" }, { HTTPS_PROXY: "", HTTP_PROXY: "  " }]) {
      assert.equal(useEnvProxy(env), "none", JSON.stringify(env));
      assert.equal(getGlobalDispatcher(), before);
    }
    assert.equal(await (await fetch(site.url)).text(), "direct");
    assert.deepEqual(proxy.asked, []);
  }).finally(async () => {
    await proxy.close();
    await site.close();
  });
});

test("a proxy variable that is not an http(s) URL sets nothing and is reported as invalid", async () => {
  await isolated(async () => {
    const before = getGlobalDispatcher();
    for (const env of [{ HTTPS_PROXY: "egress:3128" }, { HTTP_PROXY: "socks5://egress:1080" }, { HTTPS_PROXY: "http://egress:3128", HTTP_PROXY: "not a url" }]) {
      assert.equal(useEnvProxy(env), "invalid", JSON.stringify(env));
      assert.equal(getGlobalDispatcher(), before);
    }
  });
});

test("Foundry's process gets the proxy variables, and NODE_USE_ENV_PROXY=1 when a proxy is set", () => {
  assert.deepEqual(childProxyEnv({}), {});
  assert.deepEqual(childProxyEnv({ PATH: "/bin", TABLETOP_PORTAL_KEY: "x" }), {});
  assert.deepEqual(childProxyEnv({ HTTPS_PROXY: "http://egress:3128", https_proxy: "http://egress:3128", NO_PROXY: "localhost", no_proxy: "localhost", HTTP_PROXY: "http://egress:3128", http_proxy: "http://egress:3128", OTHER: "y" }), {
    HTTPS_PROXY: "http://egress:3128",
    https_proxy: "http://egress:3128",
    HTTP_PROXY: "http://egress:3128",
    http_proxy: "http://egress:3128",
    NO_PROXY: "localhost",
    no_proxy: "localhost",
    NODE_USE_ENV_PROXY: "1",
  });
  assert.deepEqual(childProxyEnv({ NO_PROXY: "localhost" }), { NO_PROXY: "localhost" }, "NO_PROXY alone turns no proxy on");
  assert.deepEqual(childProxyEnv({ HTTPS_PROXY: "http://egress:3128", NODE_USE_ENV_PROXY: "0" }), { HTTPS_PROXY: "http://egress:3128" }, "an explicit NODE_USE_ENV_PROXY is the owner's");
});

// Foundry 14.371 makes its requests to api.foundryvtt.com with Node's global fetch
// (common/utils/http.mjs); NODE_USE_ENV_PROXY=1 makes Node 24 send them through the proxy.
test("a Node child with the proxy environment sends its fetch through the proxy, as Foundry does", { timeout: 30_000 }, async () => {
  const proxy = await startProxy();
  try {
    const env = { PATH: process.env.PATH ?? "", ...childProxyEnv({ HTTPS_PROXY: proxy.url, NO_PROXY: "localhost" }) };
    const script = "fetch('https://api.foundryvtt.com/_api/license/check/').then(() => console.log('answered'), (e) => console.log('failed', e.cause?.code ?? e.message))";
    await new Promise<void>((ok, fail) => execFile(process.execPath, ["-e", script], { env, timeout: 20_000 }, (err) => (err ? fail(err) : ok())));
    assert.deepEqual(proxy.asked, ["CONNECT api.foundryvtt.com:443"]);
  } finally {
    await proxy.close();
  }
});
