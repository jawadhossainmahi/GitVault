import { desc, eq, lt } from 'drizzle-orm';
import type { Db } from '../connection';
import { auditLog, settings, workerHeartbeats } from '../schema';
import { redactObject } from '../../../logging/redact';

export type AuditRow = typeof auditLog.$inferSelect;

export class SystemStore {
  constructor(private readonly db: Db) {}

  // ---------- settings (owner preferences) ----------
  getSetting<T>(key: string): { value: T; updatedAt: Date } | undefined {
    const row = this.db.select().from(settings).where(eq(settings.key, key)).get();
    return row ? { value: JSON.parse(row.valueJson) as T, updatedAt: row.updatedAt } : undefined;
  }

  setSetting(key: string, value: unknown, now: Date): void {
    const valueJson = JSON.stringify(value);
    this.db.insert(settings).values({ key, valueJson, updatedAt: now })
      .onConflictDoUpdate({ target: settings.key, set: { valueJson, updatedAt: now } }).run();
  }

  // ---------- audit log (append-only) ----------
  audit(entry: { at: Date; action: string; targetType?: string; targetId?: number; ip?: string | null; details?: Record<string, unknown> }): void {
    this.db.insert(auditLog).values({
      at: entry.at,
      action: entry.action,
      targetType: entry.targetType ?? null,
      targetId: entry.targetId ?? null,
      ip: entry.ip ?? null,
      detailsJson: entry.details ? JSON.stringify(redactObject(entry.details)) : null,
    }).run();
  }

  listAudit(limit: number, before?: number): AuditRow[] {
    const q = this.db.select().from(auditLog);
    return (before ? q.where(lt(auditLog.id, before)) : q).orderBy(desc(auditLog.id)).limit(limit).all();
  }

  deleteAuditBefore(cutoff: Date): number {
    return this.db.delete(auditLog).where(lt(auditLog.at, cutoff)).run().changes;
  }

  // ---------- worker heartbeat ----------
  beat(workerId: string, startedAt: Date, now: Date, version: string): void {
    this.db.insert(workerHeartbeats).values({ workerId, startedAt, lastBeatAt: now, version })
      .onConflictDoUpdate({ target: workerHeartbeats.workerId, set: { lastBeatAt: now, version } }).run();
  }

  lastHeartbeat(): { workerId: string; lastBeatAt: Date; version: string } | undefined {
    return this.db.select().from(workerHeartbeats).orderBy(desc(workerHeartbeats.lastBeatAt)).limit(1).get();
  }

  pruneHeartbeats(before: Date): void {
    this.db.delete(workerHeartbeats).where(lt(workerHeartbeats.lastBeatAt, before)).run();
  }
}
