import { createHash, timingSafeEqual } from "node:crypto";
import type { Config } from "../config.ts";
import type { Person } from "../rules.ts";

const ADMIN_UID = "admin";

const digest = (s: string): Buffer => createHash("sha256").update(s).digest();

// Both values are hashed to equal length and compared in constant time; both comparisons
// always run, so the answer does not tell which one was wrong.
export function adminSignIn(cfg: Pick<Config, "adminPassword">, user: string, password: string): Person | null {
  const userOk = timingSafeEqual(digest(user), digest(ADMIN_UID));
  const passOk = timingSafeEqual(digest(password), digest(cfg.adminPassword));
  if (!userOk || !passOk || password === "") return null;
  return { uid: ADMIN_UID, name: "Administrator", admin: true };
}
