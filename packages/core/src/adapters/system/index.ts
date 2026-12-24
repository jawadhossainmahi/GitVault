import { statfs } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Clock, DiskSpace } from '../../ports';

export const systemClock: Clock = { now: () => new Date() };

export const nodeDiskSpace: DiskSpace = {
  /** Free space on the filesystem holding `path`; a path that doesn't exist yet is measured at its nearest existing parent. */
  async freeBytes(path: string) {
    for (let p = path; ; p = dirname(p)) {
      try {
        const s = await statfs(p);
        return s.bavail * s.bsize;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(p) === p) throw e;
      }
    }
  },
};

/** A clock tests can move forward. */
export class FakeClock implements Clock {
  constructor(private current: Date = new Date('2026-12-24T00:00:00.000Z')) {}
  now(): Date { return new Date(this.current.getTime()); }
  set(d: Date): void { this.current = new Date(d.getTime()); }
  advance(ms: number): void { this.current = new Date(this.current.getTime() + ms); }
}
