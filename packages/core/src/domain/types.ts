/**
 * Core domain types. Branded types make the compiler reject mix-ups such as
 * passing a branch name where a commit SHA is expected.
 */
declare const brand: unique symbol;
export type Brand<T, B extends string> = T & { readonly [brand]: B };

export type Sha = Brand<string, 'Sha'>;
export type BranchName = Brand<string, 'BranchName'>;
export type JobId = Brand<number, 'JobId'>;
export type RunId = Brand<number, 'RunId'>;
export type CredentialId = Brand<number, 'CredentialId'>;

export interface ValidationIssue {
  path: string;
  message: string;
}

export type Result<T, E = ValidationIssue> = { ok: true; value: T } | { ok: false; error: E };
export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });
export const err = <E>(error: E): Result<never, E> => ({ ok: false, error });

const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export function parseSha(input: string): Result<Sha> {
  return SHA_RE.test(input) ? ok(input as Sha) : err({ path: '', message: `Not a valid commit id: "${input.slice(0, 80)}"` });
}

export function isSha(input: string): input is Sha {
  return SHA_RE.test(input);
}

export interface RepoRef {
  provider: 'github';
  githubId: number;
  owner: string;
  name: string;
}

export type Ownership = 'owned' | 'shared';

export interface BranchMapping {
  source: BranchName;
  destination: BranchName;
}

export type Schedule =
  | { kind: 'interval'; minutes: number }
  | { kind: 'daily'; time: string; tz: string }
  | { kind: 'cron'; expression: string; tz: string };
