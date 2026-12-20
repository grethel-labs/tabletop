// Stand-ins for Foundry's main.js, written as a release folder the portal takes for 14.371 (Task
// 6's stubs, for the stop tests of main and the table manager). Started like Foundry, they listen
// on the socket from options.json and leave <FAKE_FOUNDRY_PID_DIR>/<pid> as the fake does.
// "stubborn" loads the world it is given and ignores SIGTERM; "slow" does the same but listens only
// after 1.5 s; "silent" never answers.
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

export function stubRelease(dir: string, mode: "stubborn" | "slow" | "silent"): { dir: string; build: string } {
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, "package.json"), JSON.stringify({ type: "module", release: { generation: 14, build: 371 } }));
  writeFileSync(
    resolve(dir, "main.js"),
    `import fs from "node:fs";
import http from "node:http";
import path from "node:path";
const mode = ${JSON.stringify(mode)};
const arg = (name) => process.argv.find((a) => a.startsWith("--" + name + "="))?.slice(name.length + 3);
const data = arg("dataPath");
const world = arg("world");
const options = JSON.parse(fs.readFileSync(path.join(data, "Config/options.json"), "utf8"));
if (process.env.FAKE_FOUNDRY_PID_DIR) fs.writeFileSync(path.join(process.env.FAKE_FOUNDRY_PID_DIR, String(process.pid)), "");
if (mode !== "silent") process.on("SIGTERM", () => console.log("stub ignores SIGTERM"));
const server = http.createServer((req, res) => {
  if (mode === "silent") return;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(world ? { active: true, world, users: 0, version: "14.371" } : { active: false, version: "14.371" }));
});
setTimeout(() => server.listen(options.unixSocket, () => console.log("stub " + mode + " listening, pid " + process.pid)), mode === "slow" ? 1500 : 0);
`,
  );
  return { dir, build: "14.371" };
}
