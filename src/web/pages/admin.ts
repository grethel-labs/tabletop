// The emergency admin's page: the Foundry release, dnd5e and the EULA, every table's license,
// campaign and users, modules, the last membership refresh, campaigns and the log tails. And the
// admin's actions: accept the EULA, force an unload, reset a table's license after its key changed,
// install a module, upload the release zip.
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import multipart from "@fastify/multipart";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { PackageError } from "../../foundry/packages.ts";
import { ReleaseError } from "../../foundry/release.ts";
import { AdminRefused, type Step, type TableSetup } from "../../ports.ts";
import { BLOCKED, personOf, viewer, type Web } from "../context.ts";
import { csrfField, document, html, type Html, message } from "../html.ts";
import { type Session, sameToken } from "../session.ts";

const LICENSE: Record<TableSetup["license"], string> = {
  none: "No key yet",
  "needs-eula": "Key applied; EULA not signed",
  signed: "Signed",
  "key-changed": "The key in the settings changed; this table holds the old key's license and does not start",
  "duplicate-key": "Its key in the settings is an earlier table's too; one key runs one table, so this one stays off",
};

// The license state as a badge; the long states also say why, under it.
const LICENSE_BADGE: Record<TableSetup["license"], [string, string]> = {
  none: ["", "No key"],
  "needs-eula": ["warn", "Needs EULA"],
  signed: ["ok", "Signed"],
  "key-changed": ["bad", "Key changed"],
  "duplicate-key": ["bad", "Duplicate key"],
};

function licenseCell(state: TableSetup["license"]): Html {
  const [kind, label] = LICENSE_BADGE[state];
  const why = state === "signed" ? "" : html`<span class="why">${LICENSE[state]}</span>`;
  return html`<span class="badge${kind ? ` ${kind}` : ""}">${label}</span>${why}`;
}

// A byte count as the admin reads it: "1 GiB", "256 MiB" or "1000 bytes".
function bytes(n: number): string {
  if (n % 2 ** 30 === 0) return `${n / 2 ** 30} GiB`;
  if (n % 2 ** 20 === 0) return `${n / 2 ** 20} MiB`;
  return `${n} bytes`;
}

function step(s: Step): Html | string {
  if (s.state === "ok") return html`<span class="badge ok">Installed</span>`;
  if (s.state === "pending") return html`<span class="badge warn">Under way</span>`;
  return html`<span class="badge bad">Failed</span><span class="why">${s.error ?? "no reason given"}</span>`;
}

function tail(lines: string[]): Html {
  return lines.length > 0 ? html`<pre class="log">${lines.join("\n")}</pre>` : html`<p class="muted empty">No lines yet.</p>`;
}

// license.html as plain text: its own markup never reaches the page.
function asText(page: string): string {
  const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return page
    .replace(/<(head|script|style)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<\/(p|h[1-6]|li|ol|ul|div|tr|table|blockquote)\s*>/gi, "\n\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (all, name: string) => {
      if (name.startsWith("#")) {
        const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : Number(name.slice(1));
        return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
      }
      return entities[name.toLowerCase()] ?? all;
    })
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function adminRoutes(app: FastifyInstance, web: Web): void {
  const refuse = (reply: FastifyReply, s: Session): FastifyReply =>
    web.send(reply, 403, message("Refused", "This page is for the emergency admin.", viewer(s)));

  // GET: the admin's session, or a redirect to /signin or a 403 has been sent.
  const showing = (req: FastifyRequest, reply: FastifyReply): Session | undefined => {
    const s = web.signedIn(req, reply);
    if (s && !s.admin) return void refuse(reply, s);
    return s;
  };
  // POST: the admin's session with the form's csrf, or a 403 has been sent.
  const posting = (req: FastifyRequest, reply: FastifyReply): Session | undefined => {
    const s = web.posting(req, reply);
    if (s && !s.admin) return void refuse(reply, s);
    return s;
  };

  app.get("/admin", async (req, reply) => {
    const s = showing(req, reply);
    if (!s) return reply;
    const v = viewer(s);
    const st = web.admin.status();
    const views = await web.tables.views();
    const campaigns = web.campaigns.list();
    const title = new Map(campaigns.map((c) => [c.id, c.title]));
    const methods = web.cfg.signIn.length > 0 ? web.cfg.signIn.map((m) => m.toUpperCase()).join(", ") : "none besides the emergency admin";
    const refresh = !web.cfg.ldap
      ? "No Directory: people are checked at each sign-in."
      : st.membership
        ? html`Last membership refresh: ${st.membership.at}.${st.membership.error ? html` Error: ${st.membership.error}` : ""}`
        : "No membership refresh yet.";
    const missing = st.membership?.missing ?? [];
    const groups = web.cfg.adminGroups.length === 0
      ? "Admin groups: none; only the emergency admin is an admin."
      : html`Admin groups: ${web.cfg.adminGroups.join(", ")}.${missing.length > 0 ? html` Not found in the Directory, counted as empty: ${missing.join(", ")}.` : ""}`;
    const table = (t: (typeof views)[number]): Html => {
      const setup = st.tables.find((x) => x.n === t.n);
      const license = setup
        ? html`${licenseCell(setup.license)}${setup.signing ? html` <span class="badge warn">Signing</span>` : ""}${setup.error ? html`<br><span class="muted">${setup.error}</span>` : ""}`
        : "";
      const name = t.campaignId
        ? (title.get(t.campaignId) ?? t.campaignId)
        : t.blocked
          ? html`<span class="badge warn">${BLOCKED[t.blocked]}</span>`
          : html`<span class="badge free">Free</span>`;
      const what = setup?.warning ? html`${name}<br><span class="notice">${setup.warning}</span>` : name;
      const unload = t.campaignId
        ? html`<form method="post" action="/admin/tables/${t.n}/unload" class="inline">${csrfField(v)}<button class="danger">Unload</button></form>`
        : setup?.license === "key-changed"
          ? html`<form method="post" action="/admin/tables/${t.n}/license-reset" class="inline">${csrfField(v)}<button class="danger">Reset license</button></form>`
          : "";
      return html`<tr><td>Table ${t.n}</td><td>${license}</td><td>${what}</td><td><span class="badge${t.users > 0 ? " live" : ""}">${t.users} connected</span></td><td>${unload}</td></tr>`;
    };
    const body = html`<h1>Admin</h1>
<section class="card">
<p>Sign-in methods: ${methods}.</p>
</section>
<section class="card">
<h2>Foundry</h2>
<table><tbody>
<tr><td>Release ${st.version}</td><td>${step(st.release)}</td></tr>
<tr><td>dnd5e system</td><td>${step(st.dnd5e)}</td></tr>
<tr><td>License agreement (EULA)</td><td>${st.eula
  ? html`<span class="badge ok">Accepted</span><span class="why">Accepted by ${st.eula.by} on ${st.eula.at}</span>`
  : html`<span class="badge warn">Not accepted</span>${st.release.state === "ok" ? html`<span class="why"><a href="/admin/eula">Read it and accept it</a>; tables are signed after that.</span>` : ""}`}</td></tr>
</tbody></table>
${st.release.state === "failed"
  ? html`<form method="post" action="/admin/release" enctype="multipart/form-data">${csrfField(v)}
<label>Upload the Foundry ${st.version} zip (Node.js) instead <input type="file" name="zip" accept=".zip,application/zip" required></label>
<button class="primary">Upload</button></form>`
  : ""}
</section>
<section class="card">
<h2>Tables</h2>
${views.length > 0
  ? html`<table><thead><tr><th>Table</th><th>License</th><th>Campaign</th><th>Users</th><th></th></tr></thead>
<tbody>${views.map(table)}</tbody></table>`
  : html`<p class="muted empty">No tables: the portal has no license keys.</p>`}
</section>
<section class="card">
<h2>Modules</h2>
${st.modules.length > 0
  ? html`<table><tbody>${st.modules.map((m) => html`<tr><td>${m.id}</td><td>${m.version}</td></tr>`)}</tbody></table>`
  : html`<p class="muted empty">No modules.</p>`}
<form method="post" action="/admin/modules" class="row">${csrfField(v)}
<label>Manifest URL <input type="url" name="url" required placeholder="https://github.com/.../module.json"></label>
<button class="primary">Install</button></form>
</section>
<section class="card">
<h2>Directory</h2>
<p>${refresh}</p>
<p>${groups}</p>
</section>
<section class="card">
<h2>Campaigns</h2>
${campaigns.length > 0
  ? html`<table><tbody>${campaigns.map(
      (c) => html`<tr><td><a href="/campaigns/${c.id}">${c.title}</a></td><td>owner ${c.owner}</td><td>${Object.values(c.members).filter((r) => r !== "removed").length} members</td></tr>`,
    )}</tbody></table>`
  : html`<p class="muted empty">No campaigns.</p>`}
</section>
<section class="card">
<h2>Logs</h2>
<h3>Portal</h3>
${tail(web.admin.log())}
${views.map((t) => html`<h3>Table ${t.n}</h3>
${tail(web.admin.tableLog(t.n))}`)}
</section>`;
    return web.send(reply, 200, document("Admin", body, v));
  });

  app.get("/admin/eula", async (req, reply) => {
    const s = showing(req, reply);
    if (!s) return reply;
    const v = viewer(s);
    const text = web.admin.eula();
    if (text === undefined) {
      return web.send(reply, 409, message("No license text yet", "The Foundry release is not installed, so there is no license agreement to read yet.", v));
    }
    const accepted = web.admin.status().eula;
    const body = html`<h1>Foundry's license agreement</h1>
<section class="card">
<p>Foundry asks the owner to accept this agreement. Once you accept it, the portal signs every table's license.</p>
<div class="eula">${asText(text)}</div>
${accepted
  ? html`<p>Accepted by ${accepted.by} on ${accepted.at}.</p>`
  : html`<form method="post" action="/admin/eula">${csrfField(v)}
<input type="hidden" name="sha256" value="${createHash("sha256").update(text).digest("hex")}">
<button class="primary">I accept the agreement</button></form>`}
<p><a href="/admin">Back</a></p>
</section>`;
    return web.send(reply, 200, document("License agreement", body, v));
  });

  app.post("/admin/eula", async (req, reply) => {
    const s = posting(req, reply);
    if (!s) return reply;
    try {
      web.admin.acceptEula(s.uid, web.field(req, "sha256") ?? "");
    } catch (e) {
      if (e instanceof AdminRefused) return web.send(reply, 409, message("Refused", e.message, viewer(s)));
      return web.failed(reply, s, "EULA acceptance", e);
    }
    return reply.redirect("/admin", 303);
  });

  // Also while people play: their connections end.
  app.post<{ Params: { n: string } }>("/admin/tables/:n/unload", async (req, reply) => {
    const s = posting(req, reply);
    if (!s) return reply;
    const n = /^[1-9]\d{0,3}$/.test(req.params.n) ? Number(req.params.n) : undefined;
    if (n === undefined || !web.tables.table(n)) return web.send(reply, 404, message("Not found", "There is nothing here.", viewer(s)));
    try {
      await web.tables.unload(personOf(s), n);
    } catch (e) {
      return web.failed(reply, s, "unload", e);
    }
    web.log(`table ${n}: unloaded by ${s.uid} on the admin page`);
    return reply.redirect("/admin", 303);
  });

  // The old key's license goes to the trash; the license flow then signs the configured key.
  app.post<{ Params: { n: string } }>("/admin/tables/:n/license-reset", async (req, reply) => {
    const s = posting(req, reply);
    if (!s) return reply;
    const n = /^[1-9]\d{0,3}$/.test(req.params.n) ? Number(req.params.n) : undefined;
    if (n === undefined || !web.tables.table(n)) return web.send(reply, 404, message("Not found", "There is nothing here.", viewer(s)));
    try {
      await web.admin.resetLicense(s.uid, n);
    } catch (e) {
      if (e instanceof AdminRefused) return web.send(reply, 409, message("Refused", e.message, viewer(s)));
      return web.failed(reply, s, "license reset", e);
    }
    return reply.redirect("/admin", 303);
  });

  app.post("/admin/modules", async (req, reply) => {
    const s = posting(req, reply);
    if (!s) return reply;
    try {
      await web.admin.installModule((web.field(req, "url") ?? "").trim());
    } catch (e) {
      if (e instanceof PackageError) return web.send(reply, 400, message("Not installed", e.message, viewer(s)));
      return web.failed(reply, s, "module install", e);
    }
    return reply.redirect("/admin", 303);
  });

  // The release zip as a fallback for the download. multipart/form-data is taken on this route
  // only; the csrf field comes before the file and is checked before anything is written.
  app.register(async (scope) => {
    // At fileSize the file ends early and is marked truncated, the only size check (no thrown error).
    await scope.register(multipart, { throwFileSizeLimit: false, limits: { fileSize: web.admin.maxUpload, files: 1, fields: 1, parts: 2, fieldSize: 256 } });
    scope.post("/admin/release", async (req, reply) => {
      const s = web.session(req);
      if (!s) return web.send(reply, 403, message("Refused", "This form has expired or did not come from this portal. Go back, reload the page and try again."));
      if (!s.admin) return refuse(reply, s);
      const v = viewer(s);
      if (!req.isMultipart()) return web.send(reply, 400, message("No file", "Choose the Foundry zip to upload.", v));
      const part = await req.file();
      if (!part) return web.send(reply, 400, message("No file", "Choose the Foundry zip to upload.", v));
      const csrf = part.fields.csrf;
      const token = csrf && "value" in csrf && typeof csrf.value === "string" ? csrf.value : "";
      if (!sameToken(token, s.csrf)) {
        part.file.resume();
        return web.send(reply, 403, message("Refused", "This form has expired or did not come from this portal. Go back, reload the page and try again.", v));
      }
      if (web.admin.status().release.state !== "failed") {
        part.file.resume();
        return web.send(reply, 409, message("Refused", "The Foundry release is installed already, or is being installed.", v));
      }
      const zip = resolve(web.admin.uploads(), `upload-${randomBytes(8).toString("hex")}.zip`);
      // The upload is removed before the answer goes out, whatever happened.
      let truncated = false;
      let failure: { error: unknown } | undefined;
      try {
        await pipeline(part.file, createWriteStream(zip, { mode: 0o600 }));
        // At fileSize busboy ends the file early and marks it truncated: what was written is cut
        // off and never reaches the release step.
        truncated = part.file.truncated;
        if (!truncated) await web.admin.uploadRelease(zip);
      } catch (error) {
        failure = { error };
      } finally {
        await rm(zip, { force: true });
      }
      if (truncated) {
        return web.send(reply, 413, message("Too large", `The zip is larger than ${bytes(web.admin.maxUpload)}, the most an upload may be. Foundry's Node.js zip is smaller.`, v));
      }
      if (failure) {
        const e = failure.error;
        if (e instanceof AdminRefused) return web.send(reply, 409, message("Refused", e.message, v));
        if (e instanceof ReleaseError) return web.send(reply, 400, message("Not installed", e.message, v));
        return web.failed(reply, s, "release upload", e);
      }
      web.log(`release: uploaded by ${s.uid}`);
      return reply.redirect("/admin", 303);
    });
  });
}
