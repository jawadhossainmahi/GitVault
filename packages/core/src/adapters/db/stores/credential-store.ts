import { eq, sql } from 'drizzle-orm';
import type { Db } from '../connection';
import { credentials, jobs } from '../schema';

export type CredentialRow = typeof credentials.$inferSelect;
export type CredentialInsert = Omit<typeof credentials.$inferInsert, 'id'>;

export class CredentialStore {
  constructor(private readonly db: Db) {}

  insert(values: CredentialInsert): CredentialRow {
    return this.db.insert(credentials).values(values).returning().get();
  }

  get(id: number): CredentialRow | undefined {
    return this.db.select().from(credentials).where(eq(credentials.id, id)).get();
  }

  getByLabel(label: string): CredentialRow | undefined {
    return this.db.select().from(credentials).where(eq(credentials.label, label)).get();
  }

  list(): (CredentialRow & { usedByJobs: number })[] {
    return this.db
      .select({
        c: credentials,
        usedByJobs: sql<number>`(SELECT count(*) FROM ${jobs} j WHERE j.archived_at IS NULL AND (j.source_credential_id = ${credentials.id} OR j.destination_credential_id = ${credentials.id}))`,
      })
      .from(credentials)
      .orderBy(credentials.label)
      .all()
      .map((r) => ({ ...r.c, usedByJobs: r.usedByJobs }));
  }

  update(id: number, values: Partial<CredentialInsert>): CredentialRow {
    const row = this.db.update(credentials).set(values).where(eq(credentials.id, id)).returning().get();
    if (!row) throw new Error(`credential ${id} not found`);
    return row;
  }

  delete(id: number): void {
    this.db.delete(credentials).where(eq(credentials.id, id)).run();
  }

  /** All jobs (active and archived) referencing the credential. */
  jobsUsing(id: number): { id: number; name: string; archived: boolean; enabled: boolean }[] {
    return this.db.$client
      .prepare(`SELECT id, name, archived_at IS NOT NULL AS archived, enabled FROM jobs
                WHERE source_credential_id = ? OR destination_credential_id = ? ORDER BY name`)
      .all(id, id)
      .map((r) => {
        const row = r as { id: number; name: string; archived: number; enabled: number };
        return { id: row.id, name: row.name, archived: row.archived === 1, enabled: row.enabled === 1 };
      });
  }
}
