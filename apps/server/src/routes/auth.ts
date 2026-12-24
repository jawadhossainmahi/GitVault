import { Router } from 'express';
import { changePasswordRequest, loginRequest, setupRequest } from '@gitvault/contracts';
import type { Container } from '@gitvault/core';
import { clearSessionCookie, clientIp, parse, readCookie, session, SESSION_COOKIE, setSessionCookie } from '../http';

export function authRoutes(c: Container, appVersion: string): Router {
  const r = Router();

  r.get('/health', (_req, res) => {
    const w = c.queries.workerStatus();
    res.json({ status: 'ok', version: appVersion, worker: { lastBeatAt: w.lastBeatAt, healthy: w.healthy } });
  });

  r.get('/auth/status', (_req, res) => {
    const s = res.locals.session as { username: string } | undefined;
    res.json({ setupComplete: c.auth.isSetupComplete(), authenticated: !!s, username: s?.username ?? null });
  });

  r.post('/auth/setup', async (req, res) => {
    const body = parse(setupRequest, req.body);
    const { token, session: s } = await c.auth.setupOwner(body.username, body.password, clientIp(req));
    setSessionCookie(req, res, token, s.expiresAt.getTime() - Date.now() + 7 * 86_400_000);
    res.status(201).json({ username: s.username });
  });

  r.post('/auth/login', async (req, res) => {
    const body = parse(loginRequest, req.body);
    const { token, session: s } = await c.auth.login(body.username, body.password, clientIp(req), req.headers['user-agent'] ?? null);
    setSessionCookie(req, res, token, 7 * 86_400_000);
    res.json({ username: s.username });
  });

  r.post('/auth/logout', (req, res) => {
    c.auth.logout(readCookie(req, SESSION_COOKIE), clientIp(req));
    clearSessionCookie(req, res);
    res.status(204).end();
  });

  r.post('/auth/password', async (req, res) => {
    const body = parse(changePasswordRequest, req.body);
    session(res);
    const { token } = await c.auth.changePassword(readCookie(req, SESSION_COOKIE) ?? '', body.currentPassword, body.newPassword, clientIp(req));
    setSessionCookie(req, res, token, 7 * 86_400_000);
    res.status(204).end();
  });

  return r;
}
