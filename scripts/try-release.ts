// Downloads the Foundry release with the account in the env file into a scratch cache and
// prints the zip's sha256. For the owner's trial in the test LXC:
//   npx tsx scripts/try-release.ts [/etc/tabletop/tabletop.env]
// Reads only TABLETOP_FOUNDRY_VERSION, TABLETOP_FOUNDRY_USERNAME and
// TABLETOP_FOUNDRY_PASSWORD, and prints none of their values.
import { createHash } from "node:crypto";
import { createReadStream, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { parseEnv } from "node:util";
import { ensureLayout } from "../src/layout.ts";
import { ensureRelease, releaseZip } from "../src/foundry/release.ts";

const envFile = process.argv[2] ?? "/etc/tabletop/tabletop.env";
const env: Record<string, string | undefined> = { ...process.env, ...parseEnv(readFileSync(envFile, "utf8")) };
const get = (name: string) => env[`TABLETOP_${name}`]?.trim() || undefined;
const cfg = {
  foundryVersion: get("FOUNDRY_VERSION") ?? "14.371",
  foundryUsername: get("FOUNDRY_USERNAME"),
  foundryPassword: get("FOUNDRY_PASSWORD"),
};

const root = mkdtempSync(resolve(tmpdir(), "try-release-"));
const layout = ensureLayout(resolve(root, "data"), resolve(root, "cache"));
try {
  const release = await ensureRelease(cfg, layout);
  const zip = releaseZip(layout, cfg.foundryVersion);
  const hash = createHash("sha256");
  await pipeline(createReadStream(zip), hash);
  console.log(`unpacked Foundry ${release.build} to ${release.dir}`);
  console.log(`${hash.digest("hex")}  ${zip}`);
} catch (err) {
  console.error(`try-release failed: ${(err as Error).message}`);
  process.exitCode = 1;
}
