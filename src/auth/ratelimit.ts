// Failed sign-ins per uid and per client address within a window. A key that has used up
// its failures is refused until the oldest of them ages out.
export class RateLimit {
  private readonly failures = new Map<string, number[]>();

  constructor(
    private readonly max = 10,
    private readonly windowMs = 300_000,
    private readonly now: () => number = Date.now,
  ) {}

  private recent(key: string): number[] {
    const since = this.now() - this.windowMs;
    const kept = (this.failures.get(key) ?? []).filter((t) => t > since);
    if (kept.length > 0) this.failures.set(key, kept);
    else this.failures.delete(key);
    return kept;
  }

  private keys(uid: string, address: string): string[] {
    return [`uid:${uid.toLowerCase()}`, `addr:${address}`];
  }

  // False when the uid or the address has had `max` failures inside the window.
  allowed(uid: string, address: string): boolean {
    return this.keys(uid, address).every((k) => this.recent(k).length < this.max);
  }

  fail(uid: string, address: string): void {
    const at = this.now();
    for (const k of this.keys(uid, address)) this.failures.set(k, [...this.recent(k), at]);
  }

  // A good sign-in clears the uid only: one account's success must not wipe an address's count.
  succeed(uid: string): void {
    this.failures.delete(`uid:${uid.toLowerCase()}`);
  }
}
