import { z } from 'zod';
import { BranchName, Id, IsoDate, JobHealth, Ownership, RunState, Sha, Visibility } from './common';

export const schedule = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('interval'), minutes: z.number().int().min(15, 'At least 15 minutes.').max(10_080) }),
  z.object({ kind: z.literal('daily'), time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM.'), tz: z.string().min(1) }),
  z.object({ kind: z.literal('cron'), expression: z.string().min(9).max(100), tz: z.string().min(1) }),
]);
export type Schedule = z.infer<typeof schedule>;
export const mapping = z.object({ source: BranchName, destination: BranchName });
export type Mapping = z.infer<typeof mapping>;
export const repoSelection = z.object({ credentialId: Id, githubId: z.number().int().positive() });

export const validateJobRequest = z.object({
  name: z.string().trim().max(100).optional(),
  source: repoSelection.optional(),
  destination: repoSelection.optional(),
  mappings: z.array(z.object({ source: z.string().max(255), destination: z.string().max(255) })).max(100).optional(),
  schedule: schedule.optional(),
  allowPublicDestination: z.boolean().optional(),
  authorizedBy: z.string().max(200).optional(),
});
export type ValidateJobRequest = z.infer<typeof validateJobRequest>;

export const validateJobResponse = z.object({
  valid: z.boolean(),
  issues: z.array(z.object({ path: z.string(), message: z.string() })),
  warnings: z.array(z.object({ path: z.string(), code: z.string(), message: z.string() })),
  derived: z.object({
    ownership: Ownership.nullable(),
    suggestedMappings: z.array(z.object({ source: z.string(), destination: z.string() })).nullable(),
    destinationVisibility: Visibility.nullable(),
    nextRuns: z.array(IsoDate).nullable(),
  }),
});
export type ValidateJobResponse = z.infer<typeof validateJobResponse>;

export const createJobRequest = z.object({
  name: z.string().trim().min(1, 'Required.').max(100),
  source: repoSelection,
  destination: repoSelection,
  mappings: z.array(mapping).min(1, 'Select at least one branch.').max(100),
  schedule,
  allowPublicDestination: z.boolean().default(false),
  authorizedBy: z.string().trim().min(1, 'Required.').max(200),
  authorizationNote: z.string().trim().max(2000).nullable().default(null),
  enabled: z.boolean().default(true),
  runImmediately: z.boolean().default(true),
});
export type CreateJobRequest = z.input<typeof createJobRequest>;

export const updateJobRequest = z.object({
  expectedUpdatedAt: IsoDate,
  name: z.string().trim().min(1).max(100).optional(),
  mappings: z.array(mapping).min(1).max(100).optional(),
  schedule: schedule.optional(),
  sourceCredentialId: Id.optional(),
  destinationCredentialId: Id.optional(),
  allowPublicDestination: z.boolean().optional(),
  authorizedBy: z.string().trim().min(1).max(200).optional(),
  authorizationNote: z.string().trim().max(2000).nullable().optional(),
}).strict(); // sending source/destination is an error: repositories can't change
export type UpdateJobRequest = z.infer<typeof updateJobRequest>;

const repoView = z.object({ githubId: z.number().int(), fullName: z.string(), visibility: Visibility });
export const jobWarning = z.enum(['LFS_DETECTED', 'SUBMODULES_DETECTED', 'CREDENTIAL_EXPIRING', 'CREDENTIAL_EXPIRED']);
export const jobSummary = z.object({
  id: Id,
  name: z.string(),
  enabled: z.boolean(),
  archived: z.boolean(),
  health: JobHealth,
  source: repoView,
  destination: repoView.extend({ ownership: Ownership }),
  branchCount: z.number().int(),
  schedule,
  nextRunAt: IsoDate.nullable(),
  lastSuccessAt: IsoDate.nullable(),
  lastRun: z.object({ id: Id, state: RunState, finishedAt: IsoDate.nullable() }).nullable(),
  warnings: z.array(jobWarning),
});
export type JobSummary = z.infer<typeof jobSummary>;

export const jobDetail = jobSummary.extend({
  sourceCredential: z.object({ id: Id, label: z.string() }),
  destinationCredential: z.object({ id: Id, label: z.string() }),
  mappings: z.array(z.object({
    source: z.string(), destination: z.string(),
    lastBackedUpSha: Sha.nullable(), lastBackedUpAt: IsoDate.nullable(),
    status: z.enum(['ok', 'needs_attention', 'error', 'never_run']),
  })),
  allowPublicDestination: z.boolean(),
  authorizedBy: z.string(),
  authorizationNote: z.string().nullable(),
  archivedAt: IsoDate.nullable(),
  createdAt: IsoDate,
  updatedAt: IsoDate,
});
export type JobDetail = z.infer<typeof jobDetail>;

export const jobsQuery = z.object({ includeArchived: z.enum(['true', 'false']).default('false').transform((v) => v === 'true') });

export const restoreResponse = z.object({
  cloneUrl: z.string(),
  branches: z.array(z.object({ destination: z.string(), lastBackedUpSha: Sha.nullable(), lastBackedUpAt: IsoDate.nullable(), commands: z.array(z.string()) })),
  notes: z.array(z.string()),
});
export type RestoreResponse = z.infer<typeof restoreResponse>;
