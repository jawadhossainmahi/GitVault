import { z } from 'zod';

export const Id = z.number().int().positive();
export const IdParam = z.coerce.number().int().positive();
export const IsoDate = z.iso.datetime();
export const Sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);

/** Fast syntactic checks for instant form feedback; the server runs the full git rules. */
export const BranchName = z.string().min(1, 'Required.').max(255)
  .refine((s) => !s.startsWith('-'), 'Branch names cannot start with "-".')
  .refine((s) => !/[\s~^:?*[\\]|\.\.|@\{|\/\/|^\/|\/$|\.lock$|^refs\//.test(s), 'Not a valid branch name.');

export const ApiErrorBody = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    fields: z.array(z.object({ path: z.string(), message: z.string() })).nullable(),
    details: z.record(z.string(), z.unknown()).nullable(),
    requestId: z.string(),
  }),
});
export type ApiErrorBody = z.infer<typeof ApiErrorBody>;

export const PageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  before: z.coerce.number().int().positive().optional(),
});
export const page = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item), nextBefore: z.number().int().nullable() });

export const RunState = z.enum(['queued', 'running', 'succeeded', 'succeeded_with_warnings', 'needs_attention', 'failed', 'retrying', 'interrupted', 'cancelled']);
export const RunTrigger = z.enum(['scheduled', 'catch_up', 'manual', 'retry', 'recovery', 'change']);
export const BranchAction = z.enum(['create', 'noop', 'fast-forward', 'needs-attention', 'error']);
export const AttentionReason = z.enum(['dst-ahead', 'diverged', 'source-missing']);
export const JobHealth = z.enum(['healthy', 'warning', 'needs_attention', 'failing', 'stale', 'never_run', 'disabled']);
export const Ownership = z.enum(['owned', 'shared']);
export const Visibility = z.enum(['public', 'private', 'internal']);
export const TokenType = z.enum(['fine-grained', 'classic', 'unknown']);
export type RunState = z.infer<typeof RunState>;
export type JobHealth = z.infer<typeof JobHealth>;
