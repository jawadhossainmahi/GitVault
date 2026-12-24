import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitVaultError } from '../../src/errors/gitvault-error';
import { testContainer, type TestContainer } from '../helpers/test-container';
import { remoteHead, type WorkRepo } from '../helpers/git-fixtures';

const SRC_TOKEN = `github_pat_${'SRC0token'.repeat(5)}`;
const DST_TOKEN = `github_pat_${'DST0token'.repeat(5)}`;

let c: TestContainer;
let srcWork: WorkRepo;
let srcPath: string;
let dstPath: string;

beforeEach(async () => {
  c = await testContainer();
  srcPath = c.sb.bare('acme-api');
  dstPath = c.sb.bare('me-api-backup');
  srcWork = c.sb.work('acme', srcPath);
  srcWork.commit('initial');
  srcWork.push('main');
  c.github.addToken(SRC_TOKEN, 'me', 1);
  c.github.addToken(DST_TOKEN, 'me', 1);
  c.github.addRepo(100, 'acme', 'api', srcPath, { readers: [SRC_TOKEN] });
  c.github.addRepo(200, 'me', 'api-backup', dstPath, { writers: [DST_TOKEN] });
});
afterEach(() => c.cleanup());

async function setupCredentials() {
  const src = await c.credentials.add({ label: 'Company (read)', token: SRC_TOKEN }, null);
  const dst = await c.credentials.add({ label: 'Personal (write)', token: DST_TOKEN }, null);
  return { src, dst };
}

async function createJob(overrides: Record<string, unknown> = {}) {
  const { src, dst } = await setupCredentials();
  return c.jobs.create({
    name: 'API backup',
    source: { credentialId: src.id, githubId: 100 },
    destination: { credentialId: dst.id, githubId: 200 },
    mappings: [{ source: 'main', destination: 'main' }],
    schedule: { kind: 'interval', minutes: 60 },
    allowPublicDestination: false,
    authorizedBy: 'Team lead, email 2026-12-01',
    authorizationNote: null,
    enabled: true,
    runImmediately: true,
    ...overrides,
  }, '127.0.0.1');
}

async function runQueued() {
  const run = c.queue.claimNext('test-worker');
  if (!run) throw new Error('nothing queued');
  await c.executor.execute(run);
  return c.queries.runDetail(run.id);
}

describe('AuthService', () => {
  it('setup → login → validate → logout; lockout after 5 failures', async () => {
    await c.auth.setupOwner('owner', 'correct horse battery', null);
    await expect(c.auth.setupOwner('x', 'another long password', null)).rejects.toMatchObject({ category: 'CONFLICT' });
    const { token } = await c.auth.login('owner', 'correct horse battery', '1.1.1.1', null);
    expect(c.auth.validateSession(token)?.username).toBe('owner');
    c.auth.logout(token, null);
    expect(c.auth.validateSession(token)).toBeNull();

    for (let i = 0; i < 5; i++) await expect(c.auth.login('owner', 'wrong', '2.2.2.2', null)).rejects.toMatchObject({ category: 'VALIDATION' });
    await expect(c.auth.login('owner', 'correct horse battery', '2.2.2.2', null)).rejects.toMatchObject({ category: 'RATE_LIMITED' });
    c.clock.advance(16 * 60_000);
    await expect(c.auth.login('owner', 'correct horse battery', '2.2.2.2', null)).resolves.toBeDefined();
  });

  it('sessions expire when idle; only the token hash is stored', async () => {
    const { token } = await c.auth.setupOwner('owner', 'correct horse battery', null);
    expect(c.db.$client.prepare('SELECT token_hash FROM sessions').get()).not.toEqual({ token_hash: token });
    c.clock.advance(13 * 3_600_000);
    expect(c.auth.validateSession(token)).toBeNull();
  });

  it('rejects weak passwords', async () => {
    await expect(c.auth.setupOwner('owner', 'short', null)).rejects.toMatchObject({ category: 'VALIDATION' });
    await expect(c.auth.setupOwner('ownerownerowner', 'ownerownerowner', null)).rejects.toMatchObject({ category: 'VALIDATION' });
  });
});

describe('CredentialService', () => {
  it('stores tokens encrypted and only returns masked views', async () => {
    const view = await c.credentials.add({ label: 'Company', token: SRC_TOKEN }, null);
    expect(view).toMatchObject({ tokenLast4: SRC_TOKEN.slice(-4), githubLogin: 'me' });
    expect(JSON.stringify(view)).not.toContain(SRC_TOKEN);
    expect(c.credentials.reveal(view.id)).toBe(SRC_TOKEN);
    const row = c.db.$client.prepare('SELECT token_ciphertext FROM credentials').get() as { token_ciphertext: string };
    expect(row.token_ciphertext).toMatch(/^v1\./);
    expect(row.token_ciphertext).not.toContain(SRC_TOKEN);
  });

  it('stores nothing when GitHub rejects the token', async () => {
    await expect(c.credentials.add({ label: 'Bad', token: 'github_pat_unknownunknownunknown' }, null)).rejects.toMatchObject({ category: 'AUTH_INVALID' });
    expect(c.credentials.list()).toEqual([]);
  });

  it('a ciphertext moved to another row cannot be decrypted (AAD binding)', async () => {
    const a = await c.credentials.add({ label: 'A', token: SRC_TOKEN }, null);
    const b = await c.credentials.add({ label: 'B', token: DST_TOKEN }, null);
    c.db.$client.prepare('UPDATE credentials SET token_ciphertext = (SELECT token_ciphertext FROM credentials WHERE id = ?) WHERE id = ?').run(a.id, b.id);
    expect(() => c.credentials.reveal(b.id)).toThrow(/could not be decrypted/);
  });

  it('rotation to a different GitHub user requires confirmation', async () => {
    const a = await c.credentials.add({ label: 'A', token: SRC_TOKEN }, null);
    const other = `github_pat_${'OTHERuser'.repeat(5)}`;
    c.github.addToken(other, 'someone-else', 99);
    await expect(c.credentials.rotate(a.id, other, false, null)).rejects.toMatchObject({ category: 'CONFLICT' });
    const r = await c.credentials.rotate(a.id, other, true, null);
    expect(r.identityChanged).toBe(true);
  });

  it('refuses to delete a credential in use', async () => {
    const { job } = await createJob();
    expect(() => c.credentials.remove(job.sourceCredentialId!, null)).toThrow(GitVaultError);
  });
});

describe('JobService validation', () => {
  it('derives ownership and suggests gitvault/ mappings for shared destinations', async () => {
    const { src, dst } = await setupCredentials();
    c.github.addRepo(300, 'client-org', 'delivery', c.sb.bare('client'), { writers: [DST_TOKEN] });
    const v = await c.jobs.validateDraft({
      source: { credentialId: src.id, githubId: 100 },
      destination: { credentialId: dst.id, githubId: 300 },
      mappings: [{ source: 'main', destination: 'main' }],
    });
    expect(v.derived.ownership).toBe('shared');
    expect(v.derived.suggestedMappings).toEqual([{ source: 'main', destination: 'gitvault/main' }]);
    expect(v.issues.some((i) => i.path === 'mappings.0.destination')).toBe(true);
  });

  it('refuses public destinations unless explicitly allowed', async () => {
    const { src, dst } = await setupCredentials();
    c.github.repo(200).info.visibility = 'public';
    const draft = { source: { credentialId: src.id, githubId: 100 }, destination: { credentialId: dst.id, githubId: 200 } };
    expect((await c.jobs.validateDraft(draft)).issues.some((i) => i.message.includes('public'))).toBe(true);
    const allowed = await c.jobs.validateDraft({ ...draft, allowPublicDestination: true });
    expect(allowed.warnings.map((w) => w.code)).toContain('PUBLIC_DESTINATION_OVERRIDDEN');
  });

  it('reports missing permissions', async () => {
    const { src } = await setupCredentials();
    const v = await c.jobs.validateDraft({ destination: { credentialId: src.id, githubId: 200 } });
    expect(v.issues[0]!.message).toContain('not found');
  });

  it('refuses sync loops across jobs', async () => {
    await createJob();
    const creds = c.credentials.list();
    // reverse job: backup → source on the same branches
    c.github.repo(200).readers.add(DST_TOKEN);
    c.github.repo(100).writers.add(SRC_TOKEN);
    await expect(c.jobs.create({
      name: 'Reverse', source: { credentialId: creds[1]!.id, githubId: 200 }, destination: { credentialId: creds[0]!.id, githubId: 100 },
      mappings: [{ source: 'main', destination: 'main' }], schedule: { kind: 'interval', minutes: 60 },
      allowPublicDestination: false, authorizedBy: 'me', authorizationNote: null, enabled: true, runImmediately: false,
    }, null)).rejects.toMatchObject({ category: 'VALIDATION', message: 'This job would create a sync loop.' });
  });

  it('refuses two jobs writing the same destination branch', async () => {
    const { job } = await createJob();
    await expect(c.jobs.create({
      name: 'Dup', source: { credentialId: job.sourceCredentialId!, githubId: 100 }, destination: { credentialId: job.destinationCredentialId!, githubId: 200 },
      mappings: [{ source: 'main', destination: 'main' }], schedule: { kind: 'interval', minutes: 60 },
      allowPublicDestination: false, authorizedBy: 'me', authorizationNote: null, enabled: true, runImmediately: false,
    }, null)).rejects.toMatchObject({ category: 'VALIDATION', fields: [expect.objectContaining({ path: 'mappings.0.destination' })] });
  });

  it('run now is idempotent', async () => {
    const { job, firstRun } = await createJob();
    const again = c.jobs.requestRun(job.id);
    expect(again.created).toBe(false);
    expect(again.run.id).toBe(firstRun!.id);
  });
});

describe('end-to-end: job → worker → backup (real git, fake GitHub)', () => {
  it('backs up, verifies, records results and builds read models', async () => {
    const { job } = await createJob();
    const detail = await runQueued();
    expect(detail.state).toBe('succeeded');
    expect(detail.branches[0]).toMatchObject({ action: 'create', verified: true, commitsAdded: 1 });
    expect(remoteHead(dstPath, 'main')).toBe(srcWork.head());

    const summary = c.queries.listJobs()[0]!;
    expect(summary).toMatchObject({ health: 'healthy', source: { fullName: 'acme/api' }, destination: { fullName: 'me/api-backup', ownership: 'owned' } });
    const jd = c.queries.jobDetail(job.id);
    expect(jd.mappings[0]).toMatchObject({ lastBackedUpSha: srcWork.head(), status: 'ok' });
    const restore = c.queries.restore(job.id);
    expect(restore.branches[0]!.commands[0]).toContain('git clone --branch main');
    expect(c.queries.runSteps(detail.id, 0).items.length).toBeGreaterThan(3);
  });

  it('force-push upstream → needs attention with an explanation; backup untouched', async () => {
    const base = srcWork.head();
    srcWork.commit('second');
    srcWork.push('main');
    await createJob();
    await runQueued();
    const backedUp = remoteHead(dstPath, 'main');
    srcWork.resetHard(base);
    srcWork.commit('rewritten');
    srcWork.push('main', true);
    c.jobs.requestRun(1);
    const detail = await runQueued();
    expect(detail.state).toBe('needs_attention');
    expect(detail.branches[0]!.explanation).toContain('NOT changed');
    expect(detail.suggestedAction).toContain('Review the commits');
    expect(remoteHead(dstPath, 'main')).toBe(backedUp);
    expect(c.queries.listJobs()[0]!.health).toBe('needs_attention');
  });

  it('pauses backups if the destination becomes public', async () => {
    await createJob();
    c.github.repo(200).info.visibility = 'public';
    const detail = await runQueued();
    expect(detail.state).toBe('failed');
    expect(detail.error?.message).toContain('PUBLIC');
    expect(remoteHead(dstPath, 'main')).toBeNull();
  });

  it('scheduler: catch-up after downtime enqueues exactly one run', async () => {
    const { job } = await createJob({ runImmediately: false });
    c.clock.advance(3 * 24 * 3_600_000); // PC off for 3 days
    expect(c.scheduler.tick().enqueued).toHaveLength(1);
    expect(c.scheduler.tick().enqueued).toHaveLength(0);
    const run = c.stores.runs.activeRunForJob(job.id)!;
    expect(run.trigger).toBe('catch_up');
    expect(c.stores.jobs.get(job.id)!.nextRunAt.getTime()).toBeGreaterThan(c.clock.now().getTime());
  });

  it('transient failures retry with backoff; permanent ones do not', async () => {
    const { job, firstRun } = await createJob();
    const claimed = c.queue.claimNext('w')!;
    const transient = new GitVaultError('NETWORK', 'Network problem');
    const r1 = c.queue.complete(claimed, { state: 'failed', branches: [], error: transient });
    expect(r1.state).toBe('retrying');
    const retry = c.stores.runs.get(r1.retryRunId!)!;
    expect(retry).toMatchObject({ attempt: 2, trigger: 'retry', previousRunId: firstRun!.id });
    expect(retry.notBefore.getTime() - c.clock.now().getTime()).toBe(60_000);
    expect(c.queue.claimNext('w')).toBeUndefined(); // not before backoff
    c.clock.advance(61_000);
    const claimed2 = c.queue.claimNext('w')!;
    const r2 = c.queue.complete(claimed2, { state: 'failed', branches: [], error: new GitVaultError('AUTH_INVALID', 'bad token') });
    expect(r2).toEqual({ state: 'failed', retryRunId: null });
    expect(c.stores.runs.activeRunForJob(job.id)).toBeUndefined();
  });

  it('recovery marks orphaned runs interrupted and re-queues them', async () => {
    await createJob();
    const claimed = c.queue.claimNext('dead-worker')!;
    const res = await c.recovery.run();
    expect(res).toMatchObject({ interrupted: 1, requeued: 1 });
    expect(c.stores.runs.get(claimed.id)!.state).toBe('interrupted');
    const detail = await runQueued();
    expect(detail.state).toBe('succeeded');
  });

  it('SECRETS AT REST: tokens never appear in the database, WAL, steps or logs after a full flow', async () => {
    await createJob();
    await runQueued();
    c.db.$client.pragma('wal_checkpoint(TRUNCATE)');
    const dir = join(c.sb.root, 'db');
    for (const f of readdirSync(dir)) {
      const content = readFileSync(join(dir, f));
      expect(content.includes(SRC_TOKEN), f).toBe(false);
      expect(content.includes(DST_TOKEN), f).toBe(false);
    }
  });
});
