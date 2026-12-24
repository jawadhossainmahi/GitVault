import { randomBytes } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { AuthService } from '@gitvault/core';
import { HttpError } from './errors';
import { readCookie, SESSION_COOKIE } from './http';

export function requestId(_req: Request, res: Response, next: NextFunction): void {
  const id = randomBytes(6).toString('hex');
  res.locals.requestId = id;
  res.setHeader('X-Request-Id', id);
  next();
}

/** DNS-rebinding protection: only answer to the host names GitVault is meant to be reached by. */
export function hostCheck(allowedHosts: string[]) {
  const allowed = new Set(allowedHosts.map((h) => h.toLowerCase()));
  return (req: Request, _res: Response, next: NextFunction) => {
    const host = (req.headers.host ?? '').toLowerCase();
    if (!allowed.has(host)) return next(new HttpError(400, 'BAD_HOST', 'This host name is not allowed.'));
    next();
  };
}

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** CSRF protection (with SameSite=Strict cookies): state-changing requests must come from GitVault's own origin. */
export function originCheck(allowedHosts: string[]) {
  const allowed = new Set(allowedHosts.map((h) => h.toLowerCase()));
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!MUTATING.has(req.method)) return next();
    const origin = req.headers.origin;
    let host: string | null = null;
    try {
      host = origin ? new URL(origin).host.toLowerCase() : null;
    } catch { /* invalid origin */ }
    if (!host || !allowed.has(host)) return next(new HttpError(403, 'FORBIDDEN', 'Request origin not allowed.'));
    next();
  };
}

/** JSON-only API: other content types are refused on state-changing requests. */
export function jsonOnly(req: Request, _res: Response, next: NextFunction): void {
  if (!MUTATING.has(req.method)) return next();
  const type = req.headers['content-type'];
  const hasBody = Number(req.headers['content-length'] ?? 0) > 0 || req.headers['transfer-encoding'] !== undefined;
  if (hasBody && !(type ?? '').toLowerCase().startsWith('application/json')) {
    return next(new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send JSON.'));
  }
  next();
}

export function noStore(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('Cache-Control', 'no-store');
  next();
}

export function loadSession(auth: AuthService) {
  return (req: Request, res: Response, next: NextFunction) => {
    const session = auth.validateSession(readCookie(req, SESSION_COOKIE));
    if (session) res.locals.session = session;
    next();
  };
}

const PUBLIC_PATHS = new Set(['/api/health', '/api/auth/status', '/api/auth/setup', '/api/auth/login']);

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  // baseUrl + path: inside the /api router, req.path has the mount prefix stripped.
  if (PUBLIC_PATHS.has(req.baseUrl + req.path) || res.locals.session) return next();
  next(new HttpError(401, 'UNAUTHENTICATED', 'Please log in.'));
}
