import { randomBytes } from 'node:crypto';
import type { Container, Logger } from '@gitvault/core';

export interface WorkerOptions {
  concurrency: number;
  version: string;
  heartbeatMs?: number;
  schedulerMs?: number;
  watcherMs?: number;
  pollMs?: number;
  housekeepingMs?: number;
}

/**
 * The worker's loops (module design §6.8). Each loop catches its own errors: one bad tick must never
 * stop backups. On stop(), no new runs are claimed, and in-flight runs get time to finish.
 * A run cut short by a hard kill is marked "interrupted" by Recovery on the next start.
 */
export class Worker {
  private stopping = false;
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly inFlight = new Set<Promise<void>>();
  readonly workerId = `worker-${randomBytes(4).toString('hex')}`;
  private readonly startedAt: Date;

  constructor(private readonly c: Container, private readonly logger: Logger, private readonly opts: WorkerOptions) {
    this.startedAt = c.deps.clock.now();
  }

  async start(): Promise<void> {
    await this.c.recovery.run(); // before any git process starts (stale locks are safe to remove only now)
    this.beat();
    this.every(this.opts.heartbeatMs ?? 15_000, () => this.beat());
    this.every(this.opts.schedulerMs ?? 30_000, () => { this.c.scheduler.tick(); });
    this.every(this.opts.watcherMs ?? 60_000, () => this.c.watcher.tick());
    this.every(this.opts.housekeepingMs ?? 3_600_000, () => this.c.housekeeping.tick());
    this.c.scheduler.tick();
    for (let i = 0; i < this.opts.concurrency; i++) void this.slot(i);
    this.logger.info('worker started', { workerId: this.workerId, concurrency: this.opts.concurrency });
  }

  /** Stops claiming; waits up to graceMs for running backups. Returns true if they all finished. */
  async stop(graceMs: number): Promise<boolean> {
    this.stopping = true;
    for (const t of this.timers) clearInterval(t);
    const all = Promise.all([...this.inFlight]).then(() => true);
    const timeout = new Promise<boolean>((r) => setTimeout(() => r(false), graceMs).unref());
    return Promise.race([all, timeout]);
  }

  private beat(): void {
    this.c.stores.system.beat(this.workerId, this.startedAt, this.c.deps.clock.now(), this.opts.version);
  }

  private every(ms: number, fn: () => unknown): void {
    let busy = false; // never overlap two ticks of the same loop
    this.timers.push(setInterval(() => {
      if (busy || this.stopping) return;
      busy = true;
      Promise.resolve()
        .then(fn)
        .catch((e: unknown) => this.logger.error('worker loop failed', { error: e instanceof Error ? e.message : String(e) }))
        .finally(() => { busy = false; });
    }, ms));
  }

  private async slot(index: number): Promise<void> {
    const poll = this.opts.pollMs ?? 2_000;
    while (!this.stopping) {
      let claimed = false;
      try {
        const run = this.c.queue.claimNext(`${this.workerId}/${index}`);
        if (run) {
          claimed = true;
          const p = this.c.executor.execute(run);
          this.inFlight.add(p);
          try { await p; } finally { this.inFlight.delete(p); }
        }
      } catch (e) {
        this.logger.error('worker slot failed', { slot: index, error: e instanceof Error ? e.message : String(e) });
      }
      if (!claimed) await new Promise((r) => setTimeout(r, poll));
    }
  }
}
