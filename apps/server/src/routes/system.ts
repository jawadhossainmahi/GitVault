import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Router } from 'express';
import { backupRequest, PageQuery, updateSettingsRequest } from '@gitvault/contracts';
import { GitVaultError, type Container } from '@gitvault/core';
import { clientIp, parse, toDate } from '../http';

export function systemRoutes(c: Container): Router {
  const r = Router();

  r.get('/dashboard', (_req, res) => {
    res.json(c.queries.dashboard());
  });

  r.get('/settings', (_req, res) => {
    res.json(c.settings.get());
  });

  r.patch('/settings', (req, res) => {
    const { expectedUpdatedAt, ...patch } = parse(updateSettingsRequest, req.body);
    res.json(c.settings.update(patch, toDate(expectedUpdatedAt), clientIp(req)));
  });

  r.get('/audit', (req, res) => {
    const q = parse(PageQuery, req.query);
    const rows = c.stores.system.listAudit(q.limit, q.before);
    res.json({
      items: rows.map((a) => ({ id: a.id, at: a.at, action: a.action, targetType: a.targetType, targetId: a.targetId, ip: a.ip, details: a.detailsJson ? JSON.parse(a.detailsJson) : null })),
      nextBefore: rows.length === q.limit ? rows[rows.length - 1]!.id : null,
    });
  });

  // Contains encrypted tokens and all configuration: re-check the password even with a valid session.
  r.post('/system/backup', async (req, res) => {
    const { password } = parse(backupRequest, req.body);
    if (!(await c.auth.verifyPassword(password, clientIp(req)))) {
      // Not 401: that would log the user out (API contract §11).
      throw GitVaultError.validation('Password is incorrect.', [{ path: 'password', message: 'Password is incorrect.' }]);
    }
    const now = c.deps.clock.now();
    // Private folder (mode 0700): the copy contains the encrypted tokens.
    const dir = await mkdtemp(join(tmpdir(), 'gitvault-backup-'));
    const file = join(dir, 'gitvault.sqlite');
    c.deps.db.$client.prepare('VACUUM INTO ?').run(file);
    c.stores.system.audit({ at: now, action: 'system.backup_download', ip: clientIp(req) });
    res.setHeader('Content-Type', 'application/vnd.sqlite3');
    res.download(file, `gitvault-backup-${now.toISOString().slice(0, 10)}.sqlite`, () => {
      void rm(dir, { recursive: true, force: true });
    });
  });

  return r;
}
