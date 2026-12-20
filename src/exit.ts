// The portal's exit: after its last lines have reached stdout and stderr. A write to a pipe can be
// taken by the system after process.exit() returns, and is lost then; an empty write's callback
// runs once everything written before it was taken.
export interface Drainable {
  write(chunk: string, done: () => void): boolean;
}

// Exits with code once every stream took what was written to it, or after waitMs if one does not
// (a reader that stopped reading must not keep the portal from exiting).
export function exitWhenDrained(
  code: number,
  streams: Drainable[] = [process.stdout, process.stderr],
  exit: (code: number) => void = (c) => process.exit(c),
  waitMs = 2_000,
): void {
  let left = streams.length;
  let done = false;
  const finish = (): void => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    exit(code);
  };
  const timer = setTimeout(finish, waitMs);
  for (const stream of streams) {
    stream.write("", () => {
      if (--left === 0) finish();
    });
  }
  if (streams.length === 0) finish();
}
