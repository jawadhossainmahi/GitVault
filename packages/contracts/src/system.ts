import { z } from 'zod';
import { IsoDate } from './common';
import { jobSummary } from './jobs';

export const dashboard = z.object({
  worker: z.object({ lastBeatAt: IsoDate.nullable(), healthy: z.boolean(), version: z.string().nullable() }),
  counts: z.object({ jobs: z.number().int(), healthy: z.number().int(), needsAttention: z.number().int(), failing: z.number().int(), stale: z.number().int(), running: z.number().int() }),
  jobs: z.array(jobSummary),
  banners: z.array(z.object({
    kind: z.enum(['WORKER_DOWN', 'CREDENTIAL_EXPIRING', 'CREDENTIAL_EXPIRED', 'JOBS_NEED_ATTENTION', 'DISK_LOW']),
    message: z.string(),
    link: z.string().nullable(),
  })),
  anyRunActive: z.boolean(),
});
export type Dashboard = z.infer<typeof dashboard>;

export const settings = z.object({
  runRetentionDays: z.number().int().min(30).max(3650),
  stepRetentionDays: z.number().int().min(7).max(365),
  credentialExpiryWarningDays: z.number().int().min(1).max(90),
  updatedAt: IsoDate,
});
export type Settings = z.infer<typeof settings>;
export const updateSettingsRequest = settings.omit({ updatedAt: true }).partial().extend({ expectedUpdatedAt: IsoDate });

export const auditEntry = z.object({
  id: z.number().int(), at: IsoDate, action: z.string(), targetType: z.string().nullable(), targetId: z.number().int().nullable(),
  ip: z.string().nullable(), details: z.record(z.string(), z.unknown()).nullable(),
});
export type AuditEntry = z.infer<typeof auditEntry>;
export const backupRequest = z.object({ password: z.string().min(1, 'Required.').max(256) });
