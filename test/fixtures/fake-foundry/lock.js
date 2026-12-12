// The data path lock, as Foundry takes it with proper-lockfile: a directory "<options.json>.lock"
// whose mtime is refreshed every 5 s and counts as stale after 10 s. Foundry checks first, then
// takes it with mkdir, which is atomic: of two processes only one creates the directory. proper-lockfile removes it on
// exit through signal-exit, which also catches SIGINT, SIGTERM and SIGHUP: while no other handler
// is set it removes the lock and kills the process again with the same signal.
import { mkdirSync, realpathSync, rmSync, statSync, utimesSync } from "node:fs";

const STALE = 10_000;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

export function acquireLock(file) {
  const dir = `${realpathSync(file)}.lock`;
  if (fresh(dir)) throw new Error("Foundry VTT cannot start in this directory which is already locked by another process.");
  take(dir, STALE);
  const timer = setInterval(() => {
    const now = new Date();
    try {
      utimesSync(dir, now, now);
    } catch {}
  }, STALE / 2);
  timer.unref();

  const release = () => rmSync(dir, { recursive: true, force: true });
  process.once("exit", release);
  const onSignal = (signal) => {
    if (process.listenerCount(signal) > 1) return;
    release();
    for (const s of SIGNALS) process.removeListener(s, onSignal);
    process.kill(process.pid, signal);
  };
  for (const s of SIGNALS) process.on(s, onSignal);
}

// proper-lockfile's acquire: mkdir; on EEXIST a stale lock is removed and taken once more.
function take(dir, stale) {
  try {
    mkdirSync(dir);
    return;
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
  if (stale > 0) {
    let stat;
    try {
      stat = statSync(dir);
    } catch (e) {
      if (e.code === "ENOENT") return take(dir, 0);
      throw e;
    }
    if (stat.mtimeMs < Date.now() - stale) {
      rmSync(dir, { recursive: true, force: true });
      return take(dir, 0);
    }
  }
  throw new Error("Lock file is already being held");
}

function fresh(dir) {
  try {
    return statSync(dir).mtimeMs > Date.now() - STALE;
  } catch {
    return false;
  }
}
