// HTML built from a tagged template that escapes every value. raw() marks a trusted fragment.
import { createHash } from "node:crypto";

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
  <form method="post" action="/signout" class="inline">${csrfField(viewer)}<button>Sign out</button></form>
</nav>`
    : "";
  return html`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Tabletop</title>
<link rel="stylesheet" href="/style.css">
</head>
<body>
<header><strong>Tabletop</strong>${nav}</header>
<main>
${body}
</main>
</body>
</html>
`;
}

// A page that only says something, with a way back.
export function message(title: string, text: string, viewer?: Viewer): Html {
  return document(title, html`<h1>${title}</h1><p>${text}</p><p><a href="/">Back</a></p>`, viewer);
}
