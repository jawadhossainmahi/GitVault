import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { silentLogger } from '@gitvault/core';
import { testContainer, type TestContainer } from '../../../packages/core/test/helpers/test-container';
import { createApp } from '../src/app';

const HOST = 'localhost:8080';
const ORIGIN = `http://${HOST}`;
const SRC_TOKEN = `github_pat_${'SRC0token'.repeat(5)}`;
const DST_TOKEN = `github_pat_${'DST0token'.repeat(5)}`;
const PASSWORD = 'correct horse battery';

let c: TestContainer;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  c = await testContainer();
  app = createApp(c, { allowedHosts: [HOST, '127.0.0.1:8080'], appVersion: 'test', logger: silentLogger });
  const srcPath = c.sb.bare('acme-api');
  const dstPath = c.sb.bare('me-api-backup');
  const w = c.sb.work('acme', srcPath);
  w.commit('initial');
  w.push('main');
  c.github.addToken(SRC_TOKEN, 'me', 1);
  c.github.addToken(DST_TOKEN, 'me', 1);
  c.github.addRepo(100, 'acme', 'api', srcPath, { readers: [SRC_TOKEN] });
  c.github.addRepo(200, 'me', 'api-backup', dstPath, { writers: [DST_TOKEN] });
});
afterEach(() => c.cleanup());

/** Request helpers that look like the real browser app: right Host, right Origin, session cookie. */
function api(cookie?: string) {
  const wrap = (t: request.Test) => {
    t.set('Host', HOST).set('Origin', ORIGIN);
    if (cookie) t.set('Cookie', cookie);
    return t;
  };
  return {
    get: (p: string) => wrap(request(app).get(p)),
    post: (p: string, body?: object) => { const t = wrap(request(app).post(p)); return body ? t.send(body) : t; },
    patch: (p: string, body: object) => wrap(request(app).patch(p)).send(body),
    delete: (p: string) => wrap(request(app).delete(p)),
  };
}

async function login(): Promise<string> {
  const res = await api().post('/api/auth/setup', { username: 'owner', password: PASSWORD });
  expect(res.status).toBe(201);
  const set = res.headers['set-cookie'] as unknown as string[];
  return set[0]!.split(';')[0]!;
}

async function createJob(cookie: string) {
  const a = api(cookie);
  const src = (await a.post('/api/credentials', { label: 'Company (read)', token: SRC_TOKEN })).body;
  const dst = (await a.post('/api/credentials', { label: 'Personal (write)', token: DST_TOKEN })).body;
  const res = await a.post('/api/jobs', {
    name: 'API backup',
    source: { credentialId: src.id, githubId: 100 },
    destination: { credentialId: dst.id, githubId: 200 },
    mappings: [{ source: 'main', destination: 'main' }],
    schedule: { kind: 'interval', minutes: 60 },
    authorizedBy: 'Team lead, email 2026-12-01',
    runImmediately: false,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

describe('security middleware', () => {
  it('rejects unknown Host headers (DNS rebinding)', async () => {
    const res = await request(app).get('/api/health').set('Host', 'evil.example:8080');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('BAD_HOST');
  });

  it('rejects state-changing requests without an allowed Origin (CSRF)', async () => {
    const cookie = await login();
    const none = await request(app).post('/api/auth/logout').set('Host', HOST).set('Cookie', cookie);
    expect(none.status).toBe(403);
    const evil = await request(app).post('/api/auth/logout').set('Host', HOST).set('Origin', 'http://evil.example').set('Cookie', cookie);
    expect(evil.status).toBe(403);
  });

  it('requires JSON bodies', async () => {
    const res = await api().post('/api/auth/login').set('Content-Type', 'application/x-www-form-urlencoded').send('username=a&password=b');
    expect(res.status).toBe(415);
  });

  it('public endpoints work without a session; everything else is 401', async () => {
    expect((await api().get('/api/health')).status).toBe(200);
    expect((await api().get('/api/auth/status')).body).toMatchObject({ setupComplete: false, authenticated: false });
    expect((await api().get('/api/jobs')).status).toBe(401);
    expect((await api().get('/api/credentials')).status).toBe(401);
  });

  it('sets security headers and no-store on the API', async () => {
    const res = await api().get('/api/health');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(res.headers['strict-transport-security']).toBeUndefined();
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('session cookie is HttpOnly + SameSite=Strict', async () => {
    const res = await api().post('/api/auth/setup', { username: 'owner', password: PASSWORD });
    const cookie = (res.headers['set-cookie'] as unknown as string[])[0]!;
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
  });

  it('unknown API endpoints are JSON 404s', async () => {
    const cookie = await login();
    const res = await api(cookie).get('/api/nope');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('malformed JSON is a 400, not a 500', async () => {
    const res = await api().post('/api/auth/login').set('Content-Type', 'application/json').send('{bad');
    expect(res.status).toBe(400);
  });
});

describe('auth', () => {
  it('setup once, login, logout', async () => {
    const cookie = await login();
    expect((await api().post('/api/auth/setup', { username: 'x', password: PASSWORD })).status).toBe(403);
    expect((await api(cookie).get('/api/auth/status')).body).toMatchObject({ authenticated: true, username: 'owner' });
    expect((await api(cookie).post('/api/auth/logout')).status).toBe(204);
    expect((await api(cookie).get('/api/jobs')).status).toBe(401);
    const res = await api().post('/api/auth/login', { username: 'owner', password: PASSWORD });
    expect(res.status).toBe(200);
  });

  it('wrong password is 401; lockout is 429 with Retry-After', async () => {
    await login();
    for (let i = 0; i < 5; i++) {
      expect((await api().post('/api/auth/login', { username: 'owner', password: 'wrong password!!' })).status).toBe(401);
    }
    const locked = await api().post('/api/auth/login', { username: 'owner', password: PASSWORD });
    expect(locked.status).toBe(429);
    expect(locked.body.error.code).toBe('TOO_MANY_ATTEMPTS');
    expect(locked.headers['retry-after']).toBeDefined();
  });

  it('validation errors list the fields', async () => {
    const res = await api().post('/api/auth/setup', { username: 'owner', password: 'short' });
    expect(res.status).toBe(400);
    expect(res.body.error.fields.some((f: { path: string }) => f.path === 'password')).toBe(true);
  });
});

describe('credentials', () => {
  it('never returns the token; bad GitHub token is 502, not 401', async () => {
    const cookie = await login();
    const a = api(cookie);
    const created = await a.post('/api/credentials', { label: 'Company', token: SRC_TOKEN });
    expect(created.status).toBe(201);
    expect(JSON.stringify(created.body)).not.toContain(SRC_TOKEN);
    const list = await a.get('/api/credentials');
    expect(JSON.stringify(list.body)).not.toContain(SRC_TOKEN);
    expect(list.body.items[0]).toMatchObject({ label: 'Company', githubLogin: 'me' });

    const bad = await a.post('/api/credentials', { label: 'Bad', token: `github_pat_${'nope'.repeat(10)}` });
    expect(bad.status).toBe(502);
    expect(bad.body.error.code).toBe('AUTH_INVALID');
    expect((await a.get('/api/auth/status')).body.authenticated).toBe(true); // still logged in
  });

  it('lists repositories and branches via discovery', async () => {
    const cookie = await login();
    const a = api(cookie);
    const cred = (await a.post('/api/credentials', { label: 'Company', token: SRC_TOKEN })).body;
    const repos = await a.get(`/api/credentials/${cred.id}/repositories`);
    expect(repos.status).toBe(200);
    expect(repos.body.items.map((r: { githubId: number }) => r.githubId)).toContain(100);
    const branches = await a.get(`/api/credentials/${cred.id}/repositories/100/branches`);
    expect(branches.status).toBe(200);
    expect(JSON.stringify(branches.body)).toContain('main');
  });

  it('refuses to delete a credential in use (409)', async () => {
    const cookie = await login();
    const job = await createJob(cookie);
    const res = await api(cookie).delete(`/api/credentials/${job.sourceCredential.id}`);
    expect(res.status).toBe(409);
  });
});

describe('jobs and runs', () => {
  it('validate returns issues as data (200)', async () => {
    const cookie = await login();
    const res = await api(cookie).post('/api/jobs/validate', { mappings: [{ source: 'main', destination: 'bad..name' }] });
    expect(res.status).toBe(200);
    expect(res.body.valid).toBe(false);
  });

  it('run-now is idempotent: 202 then 200 with the same run', async () => {
    const cookie = await login();
    const job = await createJob(cookie);
    const first = await api(cookie).post(`/api/jobs/${job.id}/runs`);
    expect(first.status).toBe(202);
    const second = await api(cookie).post(`/api/jobs/${job.id}/runs`);
    expect(second.status).toBe(200);
    expect(second.body.run.id).toBe(first.body.run.id);
  });

  it('runs end to end and shows up in run detail, steps and dashboard', async () => {
    const cookie = await login();
    const job = await createJob(cookie);
    const run = (await api(cookie).post(`/api/jobs/${job.id}/runs`)).body.run;
    const claimed = c.queue.claimNext('w');
    await c.executor.execute(claimed!);
    const detail = await api(cookie).get(`/api/runs/${run.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.state).toBe('succeeded');
    const steps = await api(cookie).get(`/api/runs/${run.id}/steps`);
    expect(steps.body.items.length).toBeGreaterThan(0);
    const dash = await api(cookie).get('/api/dashboard');
    expect(dash.status).toBe(200);
    const restore = await api(cookie).get(`/api/jobs/${job.id}/restore`);
    expect(restore.status).toBe(200);
  });

  it('stale update is 409', async () => {
    const cookie = await login();
    const job = await createJob(cookie);
    const stale = '2000-01-01T00:00:00.000Z';
    const res = await api(cookie).patch(`/api/jobs/${job.id}`, { name: 'Renamed', expectedUpdatedAt: stale });
    expect(res.status).toBe(409);
    const ok = await api(cookie).patch(`/api/jobs/${job.id}`, { name: 'Renamed', expectedUpdatedAt: job.updatedAt });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.name).toBe('Renamed');
  });

  it('cancel works only for queued runs', async () => {
    const cookie = await login();
    const job = await createJob(cookie);
    const run = (await api(cookie).post(`/api/jobs/${job.id}/runs`)).body.run;
    const res = await api(cookie).post(`/api/runs/${run.id}/cancel`);
    expect(res.status).toBe(200);
    expect(res.body.state).toBe('cancelled');
    expect((await api(cookie).post(`/api/runs/${run.id}/cancel`)).status).toBe(409);
  });

  it('archive hides the job from the default list', async () => {
    const cookie = await login();
    const job = await createJob(cookie);
    expect((await api(cookie).delete(`/api/jobs/${job.id}`)).status).toBe(204);
    expect((await api(cookie).get('/api/jobs')).body.items).toHaveLength(0);
    expect((await api(cookie).get('/api/jobs?includeArchived=true')).body.items).toHaveLength(1);
  });
});

describe('system', () => {
  it('backup download requires the password; wrong password is 400 (not 401)', async () => {
    const cookie = await login();
    const bad = await api(cookie).post('/api/system/backup', { password: 'not the password' });
    expect(bad.status).toBe(400);
    const ok = await api(cookie).post('/api/system/backup', { password: PASSWORD }).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (d: Buffer) => chunks.push(d));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(ok.status).toBe(200);
    expect((ok.body as Buffer).subarray(0, 15).toString()).toBe('SQLite format 3');
  });

  it('settings and audit', async () => {
    const cookie = await login();
    const s = await api(cookie).get('/api/settings');
    expect(s.status).toBe(200);
    const audit = await api(cookie).get('/api/audit');
    expect(audit.status).toBe(200);
    expect(audit.body.items.some((a: { action: string }) => a.action.startsWith('auth.'))).toBe(true);
  });
});

describe('local sources over the API', () => {
  it('inspects a folder, checks a git URL and creates a token-free job', async () => {
    const cookie = await login();
    const a = api(cookie);
    const server = c.sb.bare('team');
    const backup = c.sb.bare('mine');
    const w = c.sb.work('clone', server);
    w.commit('one');
    w.push('main');

    const inspect = await a.post('/api/local/inspect', { path: w.dir });
    expect(inspect.status).toBe(200);
    expect(inspect.body.localBranches.map((b: { name: string }) => b.name)).toEqual(['main']);
    expect(inspect.body.remotes[0].name).toBe('origin');

    const outside = await a.post('/api/local/inspect', { path: '/etc' });
    expect(outside.status).toBe(400);
    expect(outside.body.error.message).toMatch(/only read folders inside/);

    const check = await a.post('/api/git/check', { url: `file://${backup}` });
    expect(check.status).toBe(200);
    expect(check.body.branches).toEqual([]);
    const leaky = await a.post('/api/git/check', { url: 'https://me:pw@example.com/x.git' });
    expect(leaky.status).toBe(400);

    const created = await a.post('/api/jobs', {
      name: 'Folder backup',
      source: { kind: 'local', path: w.dir, refMode: 'local' },
      destination: { kind: 'git', url: `file://${backup}`, ownership: 'owned' },
      mappings: [{ source: 'main', destination: 'main' }],
      schedule: { kind: 'interval', minutes: 60 },
      authorizedBy: 'Me',
      watchChanges: true,
    });
    expect(created.status).toBe(201);
    expect(created.body.sourceCredential).toBeNull();
    expect(created.body.source.kind).toBe('local');
    expect(created.body.localSource).toEqual({ refMode: 'local', remote: null, fetchFirst: false, watchChanges: true });
  });
});
