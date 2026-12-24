import { GitVaultError } from './gitvault-error';

export interface HttpFailureInput {
  status: number;
  headers: Headers;
  bodyMessage?: string;
  tokenExpiresAt?: Date | null;
  now?: Date;
}

/** Maps a non-2xx GitHub REST response to a GitVaultError (module design §3.2). */
export function classifyHttpFailure(i: HttpFailureInput): GitVaultError {
  const now = i.now ?? new Date();
  const sso = i.headers.get('x-github-sso');
  const remaining = i.headers.get('x-ratelimit-remaining');
  const retryAfterHeader = i.headers.get('retry-after');
  const resetHeader = i.headers.get('x-ratelimit-reset');

  if (i.status === 401) {
    if (i.tokenExpiresAt && i.tokenExpiresAt.getTime() <= now.getTime()) {
      return new GitVaultError('AUTH_EXPIRED', 'This GitHub token has expired.');
    }
    return new GitVaultError('AUTH_INVALID', 'GitHub rejected the token. It may be revoked or mistyped.');
  }
  if ((i.status === 403 || i.status === 429) && (remaining === '0' || retryAfterHeader !== null)) {
    let retryAfter: Date;
    if (retryAfterHeader !== null && /^\d+$/.test(retryAfterHeader)) retryAfter = new Date(now.getTime() + Number(retryAfterHeader) * 1000);
    else if (resetHeader !== null && /^\d+$/.test(resetHeader)) retryAfter = new Date(Number(resetHeader) * 1000);
    else retryAfter = new Date(now.getTime() + 60_000);
    return new GitVaultError('RATE_LIMITED', 'GitHub rate limit reached. GitVault will wait and try again.', { retryAfter, details: { retryAfter: retryAfter.toISOString() } });
  }
  if (i.status === 403 && sso) {
    const url = /url=([^;\s]+)/.exec(sso)?.[1];
    return new GitVaultError('ORG_APPROVAL_REQUIRED', 'The organization requires this token to be authorized for SSO before it can be used.', {
      details: url ? { ssoUrl: url } : {},
    });
  }
  if (i.status === 403) return new GitVaultError('PERMISSION_DENIED', 'The token does not have permission for this action.');
  if (i.status === 404) return new GitVaultError('REPO_NOT_FOUND', 'Not found, or this token has no access to it.');
  if (i.status >= 500) return new GitVaultError('GITHUB_UNAVAILABLE', 'GitHub is temporarily unavailable.');
  return new GitVaultError('INTERNAL', `Unexpected response from GitHub (HTTP ${i.status}).`, {
    details: i.bodyMessage ? { githubMessage: i.bodyMessage.slice(0, 300) } : {},
  });
}
