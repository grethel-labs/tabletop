// Spike helper: print the users LevelDB of a stopped world. Usage: tsx dump-users.ts <worldDir>
import { ClassicLevel } from "classic-level";
import { resolve } from "node:path";

const db = new ClassicLevel<string, string>(resolve(process.argv[2], "data/users"), { valueEncoding: "utf8" });
for await (const [key, value] of db.iterator()) {
  const doc = JSON.parse(value);
  for (const f of ["password", "passwordSalt"]) if (typeof doc[f] === "string" && doc[f]) doc[f] = `<${doc[f].length} chars>`;
  console.log(key, JSON.stringify(doc));
}
await db.close();
