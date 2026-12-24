import { describe, expect, it } from 'vitest';
import { classifyGitFailure } from '../../src/errors/classify-git';
import { classifyHttpFailure } from '../../src/errors/classify-http';
import { redact, redactObject } from '../../src/logging/redact';

const git = (stderr: string, timedOut = false) => classifyGitFailure({ exitCode: 128, stderr, timedOut, operation: 'push' }).category;

describe('classifyGitFailure (real git/GitHub stderr samples)', () => {
  it.each([
    ["remote: Invalid username or password.\nfatal: Authentication failed for 'https://github.com/a/b.git/'", 'AUTH_INVALID'],
    ["fatal: could not read Username for 'https://github.com': terminal prompts disabled", 'AUTH_INVALID'],
    ['remote: The \'acme\' organization has enabled or enforced SAML SSO. To access this repository, you must re-authorize the token.', 'ORG_APPROVAL_REQUIRED'],
    ["remote: Repository not found.\nfatal: repository 'https://github.com/a/b.git/' not found", 'REPO_NOT_FOUND'],
    ["remote: Permission to a/b.git denied to user.\nfatal: unable to access 'https://github.com/a/b.git/': The requested URL returned error: 403", 'PERMISSION_DENIED'],
    ['remote: error: GH006: Protected branch update failed for refs/heads/main.', 'PROTECTED_BRANCH'],
    ['remote: error: GH001: Large files detected. You may want to try Git Large File Storage', 'FILE_TOO_LARGE'],
    ['remote: fatal: pack exceeds maximum allowed size (2.00 GiB)', 'PUSH_TOO_LARGE'],
    ['error: RPC failed; HTTP 413 curl 22 The requested URL returned error: 413', 'PUSH_TOO_LARGE'],
    [" ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs\nhint: Updates were rejected because the remote contains work", 'DIVERGED'],
    [' ! [rejected]        abc -> main (non-fast-forward)', 'DIVERGED'],
    ["fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com", 'NETWORK'],
    ['error: RPC failed; curl 56 GnuTLS recv error (-9): Error decoding the received TLS packet.\nfatal: early EOF', 'NETWORK'],
    ["fatal: unable to access 'https://github.com/a/b.git/': The requested URL returned error: 502", 'GITHUB_UNAVAILABLE'],
    ['fatal: write error: No space left on device', 'DISK_FULL'],
    ['something completely unexpected', 'INTERNAL'],
  ])('%s → %s', (stderr, expected) => expect(git(stderr)).toBe(expected));

  it('timeouts win over stderr', () => expect(git('Authentication failed', true)).toBe('TIMEOUT'));
  it('marks transient categories retryable', () => {
    expect(classifyGitFailure({ exitCode: 128, stderr: 'Could not resolve host', timedOut: false, operation: 'fetch' }).retryable).toBe(true);
    expect(classifyGitFailure({ exitCode: 128, stderr: 'Authentication failed', timedOut: false, operation: 'fetch' }).retryable).toBe(false);
  });
});

describe('classifyHttpFailure', () => {
  const h = (o: Record<string, string> = {}) => new Headers(o);
  const now = new Date('2026-12-24T00:00:00Z');
  it('maps statuses and headers', () => {
    expect(classifyHttpFailure({ status: 401, headers: h() }).category).toBe('AUTH_INVALID');
    expect(classifyHttpFailure({ status: 401, headers: h(), tokenExpiresAt: new Date('2026-12-01'), now }).category).toBe('AUTH_EXPIRED');
    const sso = classifyHttpFailure({ status: 403, headers: h({ 'x-github-sso': 'required; url=https://github.com/orgs/acme/sso?authorization_request=x' }) });
    expect(sso.category).toBe('ORG_APPROVAL_REQUIRED');
    expect(sso.details?.ssoUrl).toContain('https://github.com/orgs/acme/sso');
    const rl = classifyHttpFailure({ status: 403, headers: h({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1798070400' }), now });
    expect(rl.category).toBe('RATE_LIMITED');
    expect(rl.retryAfter?.getTime()).toBe(1798070400_000);
    expect(classifyHttpFailure({ status: 429, headers: h({ 'retry-after': '30' }), now }).retryAfter).toEqual(new Date(now.getTime() + 30_000));
    expect(classifyHttpFailure({ status: 403, headers: h() }).category).toBe('PERMISSION_DENIED');
    expect(classifyHttpFailure({ status: 404, headers: h() }).category).toBe('REPO_NOT_FOUND');
    expect(classifyHttpFailure({ status: 503, headers: h() }).category).toBe('GITHUB_UNAVAILABLE');
  });
});

describe('redaction', () => {
  const pat = `github_pat_${'A1b2'.repeat(10)}`;
  const classic = `ghp_${'x'.repeat(36)}`;
  it('masks tokens, auth headers and URL credentials', () => {
    const out = redact(`token ${pat} and ${classic}; Authorization: Bearer abc.def; https://user:secret@github.com/a/b`);
    expect(out).not.toContain(pat);
    expect(out).not.toContain(classic);
    expect(out).not.toContain('abc.def');
    expect(out).not.toContain('secret@');
  });
  it('masks sensitive keys recursively', () => {
    expect(redactObject({ a: { token: 'x', password: 'y', fine: 'ok', list: [classic] } }))
      .toEqual({ a: { token: '***', password: '***', fine: 'ok', list: ['gh*_***'] } });
  });
});
