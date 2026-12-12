// Small Express-like helpers on Node's http: cookies, bodies and replies in Express 5's formats.
// Foundry runs Express with "trust proxy" on when it listens on a Unix socket, so protocol, host
// and client address come from the X-Forwarded-* headers when they are present.

export function parseCookies(header) {
  const out = {};
  for (const part of (header ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at < 0) continue;
    const name = part.slice(0, at).trim();
    if (!name || name in out) continue;
    let value = part.slice(at + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try {
      out[name] = decodeURIComponent(value);
    } catch {
      out[name] = value;
    }
  }
  return out;
}

const firstOf = (value) => (value ?? "").split(",")[0].trim();

export const protocolOf = (req) => firstOf(req.headers["x-forwarded-proto"]) || (req.socket.encrypted ? "https" : "http");
export const hostOf = (req) => firstOf(req.headers["x-forwarded-host"]) || req.headers.host || undefined;
export const hostnameOf = (req) => {
  const host = hostOf(req);
  if (!host) return undefined;
  return host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0];
};
export const ipOf = (req) => firstOf(req.headers["x-forwarded-for"]) || req.socket.remoteAddress;

// res.cookie(name, value, {maxAge, httpOnly, sameSite, secure}) with Express 5's attribute order.
export function setCookie(res, name, value, { maxAge, httpOnly = false, secure = false, sameSite } = {}) {
  let line = `${name}=${encodeURIComponent(value)}`;
  if (maxAge !== undefined) line += `; Max-Age=${Math.floor(maxAge / 1000)}`;
  line += "; Path=/";
  if (maxAge !== undefined) line += `; Expires=${new Date(Date.now() + maxAge).toUTCString()}`;
  if (httpOnly) line += "; HttpOnly";
  if (secure) line += "; Secure";
  if (sameSite) line += `; SameSite=${sameSite[0].toUpperCase()}${sameSite.slice(1)}`;
  appendCookie(res, line);
}

export function clearCookie(res, name) {
  appendCookie(res, `${name}=; Path=/; Expires=${new Date(1).toUTCString()}`);
}

function appendCookie(res, line) {
  const old = res.getHeader("set-cookie");
  res.setHeader("set-cookie", [...(old ? [].concat(old) : []), line]);
}

export function send(res, status, body = "", type = "text/html; charset=utf-8") {
  res.statusCode = status;
  if (body !== "" && type) res.setHeader("content-type", type);
  res.setHeader("content-length", Buffer.byteLength(body));
  res.end(body);
}

export function json(res, status, value) {
  send(res, status, JSON.stringify(value), "application/json; charset=utf-8");
}

export function redirect(res, location, status = 302) {
  res.setHeader("location", location);
  send(res, status, `Found. Redirecting to ${location}`, "text/plain; charset=utf-8");
}

// express.json() and express.urlencoded(): other bodies give {}.
export async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString("utf8");
  const type = req.headers["content-type"] ?? "";
  if (!text) return {};
  if (type.includes("application/json")) return JSON.parse(text);
  if (type.includes("application/x-www-form-urlencoded")) return Object.fromEntries(new URLSearchParams(text));
  return {};
}

export function page(title, body) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${escape(title)}</title></head>`
    + `<body class="vtt">${body}</body></html>`;
}

export function escape(text) {
  return String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
