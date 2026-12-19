// Log lines shaped like Foundry's console output, which colours the level even when not on a terminal.
const COLOURS = { info: 32, warn: 33, error: 31 };

export function log(level, message) {
  const time = new Date().toISOString().replace("T", " ").slice(0, 19);
  process.stdout.write(`FoundryVTT | ${time} | [\x1b[${COLOURS[level] ?? 39}m${level}\x1b[39m] ${message}\n`);
}
