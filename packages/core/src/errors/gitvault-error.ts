/** SRS §7 failure categories, refined in module design §3. */
export const FAILURE_CATEGORIES = [
  'NETWORK', 'GITHUB_UNAVAILABLE', 'RATE_LIMITED',
  'AUTH_INVALID', 'AUTH_EXPIRED', 'ORG_APPROVAL_REQUIRED', 'PERMISSION_DENIED',
  'REPO_NOT_FOUND', 'DIVERGED', 'SOURCE_BRANCH_MISSING', 'PROTECTED_BRANCH',
  'PUSH_TOO_LARGE', 'FILE_TOO_LARGE', 'VERIFICATION_FAILED', 'DISK_FULL',
  'TIMEOUT', 'VALIDATION', 'NOT_FOUND', 'CONFLICT', 'INTERNAL',
] as const;
export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];

const RETRYABLE: ReadonlySet<FailureCategory> = new Set(['NETWORK', 'GITHUB_UNAVAILABLE', 'RATE_LIMITED', 'TIMEOUT']);

export interface FieldIssue {
  path: string;
  message: string;
}

export class GitVaultError extends Error {
  override readonly name = 'GitVaultError';
  readonly category: FailureCategory;
  /** Plain-language message, safe to show to the owner. */
  readonly userMessage: string;
  /** Extra structured data. Must never contain secrets. */
  readonly details: Record<string, unknown> | undefined;
  readonly fields: FieldIssue[] | undefined;
  readonly retryAfter: Date | undefined;

  constructor(
    category: FailureCategory,
    userMessage: string,
    opts: { details?: Record<string, unknown>; fields?: FieldIssue[]; retryAfter?: Date; cause?: unknown } = {},
  ) {
    super(userMessage, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.category = category;
    this.userMessage = userMessage;
    this.details = opts.details;
    this.fields = opts.fields;
    this.retryAfter = opts.retryAfter;
  }

  get retryable(): boolean {
    return RETRYABLE.has(this.category);
  }

  static validation(message: string, fields: FieldIssue[] = [], details?: Record<string, unknown>): GitVaultError {
    return new GitVaultError('VALIDATION', message, { fields, ...(details ? { details } : {}) });
  }
}

export function isGitVaultError(e: unknown): e is GitVaultError {
  return e instanceof GitVaultError;
}

/** Wraps unknown errors so callers always deal with GitVaultError. */
export function toGitVaultError(e: unknown): GitVaultError {
  if (isGitVaultError(e)) return e;
  return new GitVaultError('INTERNAL', 'An unexpected error occurred.', { cause: e });
}
