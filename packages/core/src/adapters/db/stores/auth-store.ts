import { and, eq, gt, lt, ne, sql } from 'drizzle-orm';
import type { Db } from '../connection';
import { loginAttempts, owner, sessions } from '../schema';

export type OwnerRow = typeof owner.$inferSelect;
export type SessionRow = typeof sessions.$inferSelect;

export class AuthStore {
  constructor(private readonly db: Db) {}

  getOwner(): OwnerRow | undefined {
    return this.db.select().from(owner).where(eq(owner.id, 1)).get();
  }

  createOwner(username: string, passwordHash: string, now: Date): void {
    this.db.insert(owner).values({ id: 1, username, passwordHash, passwordChangedAt: now, createdAt: now, updatedAt: now }).run();
  }

  updatePassword(passwordHash: string, now: Date): void {
    this.db.update(owner).set({ passwordHash, passwordChangedAt: now, updatedAt: now }).where(eq(owner.id, 1)).run();
  }

  createSession(s: Omit<typeof sessions.$inferInsert, 'id'>): SessionRow {
    return this.db.insert(sessions).values(s).returning().get();
  }

  findSession(tokenHash: string): SessionRow | undefined {
    return this.db.select().from(sessions).where(eq(sessions.tokenHash, tokenHash)).get();
  }

  touchSession(id: number, now: Date, idleExpiresAt: Date): void {
    this.db.update(sessions).set({ lastSeenAt: now, idleExpiresAt }).where(eq(sessions.id, id)).run();
  }

  deleteSession(id: number): void {
    this.db.delete(sessions).where(eq(sessions.id, id)).run();
  }

  deleteSessionsExcept(keepId: number | null): void {
    if (keepId === null) this.db.delete(sessions).run();
    else this.db.delete(sessions).where(ne(sessions.id, keepId)).run();
  }

  deleteExpiredSessions(now: Date): number {
    return this.db.delete(sessions).where(sql`${sessions.absoluteExpiresAt} < ${now.getTime()} OR ${sessions.idleExpiresAt} < ${now.getTime()}`).run().changes;
  }

  recordLoginAttempt(ip: string, username: string | null, success: boolean, at: Date): void {
    this.db.insert(loginAttempts).values({ ip, username: username?.slice(0, 64) ?? null, success, attemptedAt: at }).run();
  }

  recentFailures(ip: string, since: Date): { count: number; oldest: Date | null } {
    const row = this.db.select({ count: sql<number>`count(*)`, oldest: sql<number | null>`min(${loginAttempts.attemptedAt})` })
      .from(loginAttempts)
      .where(and(eq(loginAttempts.ip, ip), eq(loginAttempts.success, false), gt(loginAttempts.attemptedAt, since)))
      .get();
    return { count: row?.count ?? 0, oldest: row?.oldest ? new Date(row.oldest) : null };
  }

  clearFailures(ip: string): void {
    this.db.delete(loginAttempts).where(and(eq(loginAttempts.ip, ip), eq(loginAttempts.success, false))).run();
  }

  deleteLoginAttemptsBefore(cutoff: Date): number {
    return this.db.delete(loginAttempts).where(lt(loginAttempts.attemptedAt, cutoff)).run().changes;
  }
}
