// Config/license.json as Foundry keeps it: the key first, then a signature once the EULA is agreed.
// Foundry fetches the signature from foundryvtt.com and checks it with its public key; the fake
// makes one up and trusts any signature it finds.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { log } from "./log.js";

const EULA_VERSION = "11.293";
const validKey = (key) => /^[A-Z0-9]{24}$/.test(key);

export class License {
  constructor(configDir) {
    this.path = resolve(configDir, "license.json");
    this.host = hostname().replace(/[^\x00-\x7F]/g, "?");
    this.data = this.#read();
    this.signed = false;
  }

  get license() {
    return this.data.license || null;
  }

  get needsSignature() {
    return !this.signed;
  }

  verify() {
    if (this.data.license && !validKey(this.data.license)) {
      log("warn", "Invalid license key format detected, expiring license file.");
      rmSync(this.path, { force: true });
      this.data = {};
    }
    if (!this.data.signature) {
      log("warn", "Software license requires signature.");
      return (this.signed = false);
    }
    if (newer(EULA_VERSION, this.data.version || "0.0.0")) {
      log("warn", "Software license requires EULA signature.");
      return (this.signed = false);
    }
    log("info", "Software license verification succeeded");
    return (this.signed = true);
  }

  applyLicense(key) {
    if (!key) return this.#write({ license: null, signature: null });
    key = key.replace(/-/g, "").trim();
    if (!validKey(key)) throw new Error("Invalid license key format");
    return this.#write({ license: key, signature: undefined });
  }

  sign() {
    const desired = JSON.stringify({ host: this.host, license: this.data.license, version: EULA_VERSION });
    this.#write({ signature: createHash("sha256").update(`fake:${desired}`).digest("base64") });
    const message = "License signature successfully created. Thank you and please enjoy Foundry Virtual Tabletop.";
    log("info", message);
    this.verify();
    return { status: "success", message };
  }

  #read() {
    if (!existsSync(this.path)) return {};
    try {
      return JSON.parse(readFileSync(this.path, "utf8"));
    } catch (e) {
      log("error", `Unable to read software license file:\n${e.message}`);
      return {};
    }
  }

  // As Foundry's: an undefined field keeps the old value, null clears it.
  #write({ license, signature } = {}) {
    const data = {
      host: this.host,
      license: license !== undefined ? license : this.data.license,
      version: EULA_VERSION,
      time: new Date(),
      signature: signature !== undefined ? signature : this.data.signature,
    };
    writeFileSync(this.path, JSON.stringify(data, null, 2));
    this.data = JSON.parse(JSON.stringify(data));
  }
}

function newer(a, b) {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  }
  return false;
}
