// HTML built from a tagged template that escapes every value. raw() marks a trusted fragment.
import { createHash } from "node:crypto";
import type { Brand } from "../brand.ts";

export class Html {
  constructor(readonly value: string) {}
  toString(): string {
    return this.value;
  }
}

export const raw = (s: string): Html => new Html(s);

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

function escape(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ESCAPES[c]!);
}

function render(v: unknown): string {
  if (v instanceof Html) return v.value;
  if (Array.isArray(v)) return v.map(render).join("");
  if (v === undefined || v === null || v === false) return "";
  return escape(String(v));
}

export function html(strings: TemplateStringsArray, ...values: unknown[]): Html {
  let out = strings[0]!;
  values.forEach((v, i) => {
    out += render(v) + strings[i + 1]!;
  });
  return new Html(out);
}

// The only script on any page: the confirmation before a campaign is deleted.
export const CONFIRM_DELETE = "return confirm('Delete this campaign? Its folder moves to the trash and is removed after 30 days.')";
const confirmHash = createHash("sha256").update(CONFIRM_DELETE).digest("base64");

export const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy":
    `default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; ` +
    `script-src 'unsafe-hashes' 'sha256-${confirmHash}'`,
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "cache-control": "no-store",
};

// What the page frame needs to know about who is signed in.
export interface Viewer {
  name: string;
  admin: boolean;
  csrf: string;
}

export const csrfField = (v: Viewer): Html => html`<input type="hidden" name="csrf" value="${v.csrf}">`;

export function document(title: string, body: Html, viewer?: Viewer): Html {
  const nav = viewer
    ? html`<nav>
  <a href="/">Home</a>${viewer.admin ? html` <a href="/admin">Admin</a>` : ""}
  <span class="who">${viewer.name}</span>
  <form method="post" action="/signout" class="inline">${csrfField(viewer)}<button class="ghost">Sign out</button></form>
</nav>`
    : "";
  return html`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Tabletop</title>
<link rel="stylesheet" href="/style.css">
${raw(BRAND_HEAD)}
</head>
<body>
<header${viewer ? "" : raw(' class="bare"')}>${raw(BRAND_LOGO)}${nav}</header>
<main>
${body}
</main>
</body>
</html>
`;
}

// Where the page frame puts the favicon links and the logo. web.send fills them in from the brand
// files the portal found (withBrand), so pages need not know which there are. No escaped value
// can hold these comments: "<" is always escaped.
const BRAND_HEAD = "<!--brand-head-->";
const BRAND_LOGO = "<!--brand-logo-->";

export function withBrand(page: string, brand: Brand): string {
  const head = [
    brand.has("icon.svg") ? '<link rel="icon" type="image/svg+xml" href="/brand/icon.svg">' : "",
    brand.has("icon-512.png") ? '<link rel="apple-touch-icon" href="/brand/icon-512.png">' : "",
  ].join("");
  const dark = brand.has("logo-dark.svg") ? '<source media="(prefers-color-scheme: dark)" srcset="/brand/logo-dark.svg">' : "";
  const logo = brand.has("logo-light.svg")
    ? `<a href="/" class="brand"><picture>${dark}<img src="/brand/logo-light.svg" alt="tabletop by Grethel Labs"></picture></a>`
    : "<strong>Tabletop</strong>";
  return page.replace(BRAND_HEAD, head).replace(BRAND_LOGO, logo);
}

// A page that only says something, with a way back.
export function message(title: string, text: string, viewer?: Viewer): Html {
  return document(title, html`<section class="card message"><h1>${title}</h1><p>${text}</p><p><a href="/">Back</a></p></section>`, viewer);
}
