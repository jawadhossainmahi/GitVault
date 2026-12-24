import { GitVaultError, type FailureCategory } from './gitvault-error';

export interface GitFailureInput {
  exitCode: number | null;
  stderr: string;
  timedOut: boolean;
  operation: string;
}

/**
 * Ordered patterns: the first match wins. git runs with LC_ALL=C, so messages are English.
 * Every row has a test with a real stderr sample (test/errors/classify-git.test.ts).
 */
const PATTERNS: { re: RegExp; category: FailureCategory; message: string }[] = [
  { re: /SAML|single sign-on|\bSSO\b/i, category: 'ORG_APPROVAL_REQUIRED', message: 'The organization requires this token to be authorized for SSO (or approved) before it can be used.' },
  { re: /Authentication failed|Invalid username or (password|token)|could not read (Username|Password)/i, category: 'AUTH_INVALID', message: 'GitHub rejected the token. It may be revoked, expired or mistyped.' },
  { re: /GH006|protected branch/i, category: 'PROTECTED_BRANCH', message: 'The destination branch is protected and rejected the push.' },
  { re: /GH001|Large files detected|exceeds GitHub's file size limit/i, category: 'FILE_TOO_LARGE', message: 'The source contains a file larger than GitHub allows (100 MB), so the destination rejected it.' },
  { re: /pack exceeds maximum allowed size|HTTP 413|RPC failed; HTTP 413/i, category: 'PUSH_TOO_LARGE', message: 'The push was larger than GitHub accepts in one go.' },
  { re: /non-fast-forward|\[rejected\].*fetch first|Updates were rejected because|\(fetch first\)/i, category: 'DIVERGED', message: 'The destination branch changed and can no longer be fast-forwarded.' },
  { re: /Repository not found|repository '.*' not found|does not appear to be a git repository/i, category: 'REPO_NOT_FOUND', message: 'Repository not found, or this token has no access to it.' },
  { re: /Permission to .* denied|The requested URL returned error: 403|HTTP 403/i, category: 'PERMISSION_DENIED', message: 'The token does not have permission for this repository.' },
  { re: /No space left on device/i, category: 'DISK_FULL', message: 'The disk is full.' },
  { re: /The requested URL returned error: 5\d\d|HTTP 5\d\d|Internal Server Error|Service Unavailable|Bad Gateway/i, category: 'GITHUB_UNAVAILABLE', message: 'GitHub is temporarily unavailable.' },
  { re: /Could not resolve host|Connection timed out|Connection refused|Connection reset|early EOF|unexpected disconnect|Failed to connect|Operation timed out|TLS|SSL_ERROR|gnutls_handshake|remote end hung up/i, category: 'NETWORK', message: 'Network problem while talking to GitHub.' },
  { re: /The requested URL returned error: 429|rate limit/i, category: 'RATE_LIMITED', message: 'GitHub rate limit reached.' },
];

export function classifyGitFailure(input: GitFailureInput): GitVaultError {
  if (input.timedOut) {
    return new GitVaultError('TIMEOUT', `git ${input.operation} took too long and was stopped.`, { details: { operation: input.operation } });
  }
  for (const p of PATTERNS) {
    if (p.re.test(input.stderr)) {
      return new GitVaultError(p.category, p.message, { details: { operation: input.operation, exitCode: input.exitCode } });
    }
  }
  return new GitVaultError('INTERNAL', `git ${input.operation} failed unexpectedly (exit code ${input.exitCode}).`, {
    details: { operation: input.operation, exitCode: input.exitCode },
  });
}
