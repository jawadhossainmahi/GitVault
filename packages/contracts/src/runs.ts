import { z } from 'zod';
import { AttentionReason, BranchAction, Id, IsoDate, RunProgress, RunState, RunTrigger, Sha } from './common';

const apiErr = z.object({ code: z.string(), message: z.string() });

export const runSummary = z.object({
  id: Id, ref: z.string(), jobId: Id, jobRef: z.string(), jobName: z.string(), attempt: z.number().int(), trigger: RunTrigger, state: RunState,
  queuedAt: IsoDate, startedAt: IsoDate.nullable(), finishedAt: IsoDate.nullable(), durationMs: z.number().int().nullable(),
  branchesTotal: z.number().int().nullable(), branchesChanged: z.number().int().nullable(), commitsAdded: z.number().int().nullable(),
  error: apiErr.nullable(), nextAttemptRunId: Id.nullable(), nextAttemptRunRef: z.string().nullable(),
  progress: RunProgress.nullable(),
});
export type RunSummary = z.infer<typeof runSummary>;

export const branchResult = z.object({
  sourceBranch: z.string(), destinationBranch: z.string(), action: BranchAction, attentionReason: AttentionReason.nullable(),
  srcTip: Sha.nullable(), oldDstTip: Sha.nullable(), newDstTip: Sha.nullable(), commitsAdded: z.number().int().nullable(),
  verified: z.boolean(), warnings: z.array(z.enum(['LFS_DETECTED', 'SUBMODULES_DETECTED'])), error: apiErr.nullable(), explanation: z.string().nullable(),
});
export type BranchResult = z.infer<typeof branchResult>;

export const runDetail = runSummary.extend({
  previousRunId: Id.nullable(), previousRunRef: z.string().nullable(), workerId: z.string().nullable(), branches: z.array(branchResult), suggestedAction: z.string().nullable(),
});
export type RunDetail = z.infer<typeof runDetail>;

export const runsQuery = z.object({
  jobId: z.coerce.number().int().positive().optional(),
  state: z.string().optional().transform((s) => (s ? s.split(',').map((x) => x.trim()) : undefined)).pipe(z.array(RunState).optional()),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  before: z.coerce.number().int().positive().optional(),
  search: z.string().trim().max(200).optional().transform((s) => s || undefined),
});

export const runStep = z.object({ seq: z.number().int(), at: IsoDate, level: z.enum(['info', 'warn', 'error']), message: z.string() });
export const stepsQuery = z.object({ afterSeq: z.coerce.number().int().min(0).default(0) });
export const stepsResponse = z.object({ items: z.array(runStep), lastSeq: z.number().int(), complete: z.boolean() });
export type StepsResponse = z.infer<typeof stepsResponse>;
export const runNowResponse = z.object({ run: runSummary, created: z.boolean() });
