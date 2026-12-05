/**
 * Circuit breaker for the local model: after a failure it reports "open" for `cooldownMs`, so
 * callers skip the model (and its timeout) and use the plain ranked rows instead.
 */
export class Breaker {
  private openUntil = 0;

  constructor(
    private readonly cooldownMs: () => number,
    private readonly now: () => number = Date.now,
  ) {}

  get isOpen(): boolean {
    return this.now() < this.openUntil;
  }

  fail(): void {
    this.openUntil = this.now() + this.cooldownMs();
  }

  succeed(): void {
    this.openUntil = 0;
  }
}
