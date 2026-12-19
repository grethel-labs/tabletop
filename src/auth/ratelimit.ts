// Sign-in attempts per uid and per client address within a window. An attempt is counted when
// it begins, before the slow directory bind, so parallel attempts cannot slip past the limit.
export class RateLimit {
  private readonly attempts = new Map<string, number[]>();
  private static readonly SWEEP_AT = 1000;
  private sweptAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly max = 10,
    private readonly windowMs = 300_000,
    private readonly now: () => number = Date.now,
  ) {}

  private recent(key: string): number[] {
    const since = this.now() - this.windowMs;
    const kept = (this.attempts.get(key) ?? []).filter((t) => t > since);
    if (kept.length > 0) this.attempts.set(key, kept);
    else this.attempts.delete(key);
    return kept;
  }

  private sweep(): void {
    if (this.attempts.size < RateLimit.SWEEP_AT) return;
    const at = this.now();
    if (at - this.sweptAt < this.windowMs) return;
    this.sweptAt = at;
    for (const key of [...this.attempts.keys()]) this.recent(key);
  }

  private keys(uid: string, address: string): string[] {
    return [`uid:${uid.toLowerCase()}`, `addr:${address}`];
  }

  // Records the attempt and returns true, or returns false (recording nothing) when the uid or
  // the address has already used up `max` attempts inside the window.
  begin(uid: string, address: string): boolean {
    this.sweep();
    const keys = this.keys(uid, address);
    const lists = keys.map((k) => this.recent(k));
    if (lists.some((l) => l.length >= this.max)) return false;
    const at = this.now();
    keys.forEach((k, i) => this.attempts.set(k, [...lists[i]!, at]));
    return true;
  }

  // A good sign-in clears the uid and gives back this attempt's count on the address.
  succeed(uid: string, address?: string): void {
    this.attempts.delete(`uid:${uid.toLowerCase()}`);
    if (address !== undefined) {
      const list = this.recent(`addr:${address}`);
      list.pop();
      if (list.length > 0) this.attempts.set(`addr:${address}`, list);
      else this.attempts.delete(`addr:${address}`);
    }
  }

  size(): number {
    return this.attempts.size;
  }
}
