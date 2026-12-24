import type { NextFunction, Request, Response } from 'express';
import { isGitVaultError, type Logger } from '@gitvault/core';

interface Mapped { status: number; code: string; headers?: Record<string, string> }

const UPSTREAM_502 = new Set(['AUTH_INVALID', 'AUTH_EXPIRED', 'ORG_APPROVAL_REQUIRED', 'PERMISSION_DENIED', 'REPO_NOT_FOUND']);
const UPSTREAM_503 = new Set(['GITHUB_UNAVAILABLE', 'NETWORK', 'TIMEOUT']);

/**
 * API contract §2.2. Note: a bad *GitHub* token is a 502, never a 401:
 * 401 means "your GitVault session expired" and makes the UI log out.
 */
export function mapError(category: string, details: Record<string, unknown> | undefined, retryAfter?: Date): Mapped {
  const reason = details?.reason;
  if (reason === 'BAD_CREDENTIALS') return { status: 401, code: 'UNAUTHENTICATED' };
  if (reason === 'SETUP_DONE') return { status: 403, code: 'FORBIDDEN' };
  if (category === 'RATE_LIMITED') {
    const secs = retryAfter ? Math.max(1, Math.ceil((retryAfter.getTime() - Date.now()) / 1000)) : 60;
    if (reason === 'LOGIN_LOCKED') return { status: 429, code: 'TOO_MANY_ATTEMPTS', headers: { 'Retry-After': String(secs) } };
    return { status: 503, code: 'RATE_LIMITED', headers: { 'Retry-After': String(secs) } };
  }
  if (category === 'VALIDATION') return { status: 400, code: 'VALIDATION' };
  if (category === 'NOT_FOUND') return { status: 404, code: 'NOT_FOUND' };
  if (category === 'CONFLICT') return { status: 409, code: 'CONFLICT' };
  if (UPSTREAM_502.has(category)) return { status: 502, code: category };
  if (UPSTREAM_503.has(category)) return { status: 503, code: category };
  return { status: 500, code: 'INTERNAL' };
}

export class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

export function errorHandler(logger: Logger) {
  return (err: unknown, req: Request, res: Response, _next: NextFunction): void => {
    const requestId = String(res.locals.requestId ?? '');
    const send = (status: number, code: string, message: string, fields: unknown = null, details: unknown = null) =>
      res.status(status).json({ error: { code, message, fields, details, requestId } });

    if (err instanceof HttpError) {
      send(err.status, err.code, err.message);
      return;
    }
    // body-parser errors (malformed JSON, too large)
    if (typeof err === 'object' && err !== null && 'type' in err) {
      const t = (err as { type: string }).type;
      if (t === 'entity.parse.failed') { send(400, 'VALIDATION', 'Request body is not valid JSON.'); return; }
      if (t === 'entity.too.large') { send(413, 'VALIDATION', 'Request body is too large.'); return; }
    }
    if (isGitVaultError(err)) {
      const m = mapError(err.category, err.details, err.retryAfter);
      if (m.status >= 500) logger.warn('request failed', { requestId, path: req.path, category: err.category, message: err.message });
      for (const [k, v] of Object.entries(m.headers ?? {})) res.setHeader(k, v);
      // details.reason (e.g. IDENTITY_CHANGE, STALE, IN_USE) lets the UI choose the right follow-up; none of it is secret.
      const details = err.details && Object.keys(err.details).length > 0 ? err.details : null;
      send(m.status, m.code, err.userMessage, err.fields && err.fields.length > 0 ? err.fields : null, details);
      return;
    }
    logger.error('unhandled error', { requestId, path: req.path, error: err instanceof Error ? `${err.name}: ${err.message}\n${err.stack}` : String(err) });
    send(500, 'INTERNAL', 'Internal error.');
  };
}
