// Log lines shaped like Foundry's console output.
export function log(level, message) {
  const time = new Date().toISOString().replace("T", " ").slice(0, 19);
  process.stdout.write(`FoundryVTT | ${time} | [${level}] ${message}\n`);
}
