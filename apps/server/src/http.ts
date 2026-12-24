import type { Request, Response } from 'express';
import type { z } from 'zod';
import { GitVaultError, type Session } from '@gitvault/core';

/** Parses input with a contract schema; failures become VALIDATION errors with field paths. */
export function parse<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const r = schema.safeParse(value ?? {});
  if (r.success) return r.data;
  const fields = r.error.issues.map((i) => ({ path: i.path.join('.') || '(body)', message: i.message }));
  throw GitVaultError.validation('Some fields are invalid.', fields);
}

export const clientIp = (req: Request): string => req.socket.remoteAddress ?? 'unknown';

export function session(res: Response): Session {
  const s = res.locals.session as Session | undefined;
  if (!s) throw new GitVaultError('INTERNAL', 'No session on an authenticated route.');
  return s;
}

export const SESSION_COOKIE = 'gv_session';

export function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

export function setSessionCookie(req: Request, res: Response, token: string, maxAgeMs: number): void {
  res.cookie(SESSION_COOKIE, token, { httpOnly: true, sameSite: 'strict', path: '/', maxAge: maxAgeMs, secure: req.secure });
}

export function clearSessionCookie(req: Request, res: Response): void {
  res.clearCookie(SESSION_COOKIE, { httpOnly: true, sameSite: 'strict', path: '/', secure: req.secure });
}

export const toDate = (iso: string): Date => new Date(iso);
