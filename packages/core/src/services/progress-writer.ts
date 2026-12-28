import type { RunProgress } from '../domain/run-progress';

/**
 * Stores live progress without flooding the database: git can report dozens of updates a second.
 * A change of phase, branch or transfer kind is written at once; updates within one of those
 * (45% → 46% → ...) at most once per interval, always the latest one. Writes never overlap.
 */
export class ProgressWriter {
  private latest: RunProgress | null = null;
  private lastKey = '';
  private lastWrite = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private chain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(
    private readonly write: (p: RunProgress) => Promise<void>,
    private readonly opts: { intervalMs?: number; now?: () => number; onError?: (e: unknown) => void } = {},
  ) {}

  private get interval(): number { return this.opts.intervalMs ?? 800; }
  private now(): number { return (this.opts.now ?? Date.now)(); }

  push(p: RunProgress): void {
    if (this.closed) return;
    this.latest = p;
    const since = this.now() - this.lastWrite;
    if (keyOf(p) !== this.lastKey || since >= this.interval) {
      this.flush();
    } else if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), this.interval - since);
      this.timer.unref?.();
    }
  }

  /** Stops writing; resolves once the last write is done (the run's finish() then clears progress). */
  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.latest = null;
    await this.chain;
  }

  private flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const p = this.latest;
    if (!p || this.closed) return;
    this.latest = null;
    this.lastKey = keyOf(p);
    this.lastWrite = this.now();
    this.chain = this.chain.then(() => this.write(p)).catch((e: unknown) => this.opts.onError?.(e));
  }
}

const keyOf = (p: RunProgress) => `${p.phase}|${p.branchIndex ?? ''}|${p.transfer?.label ?? ''}`;
