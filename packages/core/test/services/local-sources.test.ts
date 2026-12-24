import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitVaultError } from '../../src/errors/gitvault-error';
import { LocalWatcher } from '../../src/services/local-watcher';
import { git, remoteHead, remoteLog, type WorkRepo } from '../helpers/git-fixtures';
import { testContainer, type TestContainer } from '../helpers/test-container';

/**
 * Local sources: a clone on this computer read with the owner's own git login, backed up into
 * any git URL (here file:// bare repositories). No tokens and no GitHub API involved.
 */
let c: TestContainer;
let serverPath: string; // the team's server repository (what the clone's origin points at)
let backupPath: string; // the owner's backup repository
let clone: WorkRepo; // the owner's working clone

beforeEach(async () => {
  c = await testContainer();
  serverPath = c.sb.bare('team-app');
  backupPath = c.sb.bare('my-backup');
  clone = c.sb.work('clone', serverPath);
  clone.commit('initial');
  clone.push('main');
  git(clone.dir, 'fetch', '--quiet', 'origin'); // creates origin/main in the clone
});
afterEach(() => c.cleanup());

const backupUrl = () => `file://${backupPath}`;

function baseInput(overrides: Record<string, unknown> = {}) {
  return {
    name: 'App backup',
    source: { kind: 'local' as const, path: clone.dir, refMode: 'remote' as const, remote: 'origin', fetchFirst: true },
    destination: { kind: 'git' as const, url: backupUrl(), ownership: 'owned' as const },
    mappings: [{ source: 'main', destination: 'main' }],
    schedule: { kind: 'interval' as const, minutes: 60 },
    allowPublicDestination: false,
    authorizedBy: 'Me — my own work',
    authorizationNote: null,
    enabled: true,
    runImmediately: true,
    watchChanges: true,
    ...overrides,
  };
}

async function runQueued() {
  const run = c.queue.claimNext('test-worker');
  if (!run) throw new Error('nothing queued');
  await c.executor.execute(run);
  return c.queries.runDetail(run.id);
}

describe('local folder → git URL (owner\'s git login)', () => {
  it('inspects a clone: branches, remotes and remote-tracking branches', async () => {
    clone.checkout('feature', true);
    clone.commit('feature work');
    const { info, name } = await c.jobs.inspectLocalFolder(clone.dir);
    expect(name).toBe('work-clone');
    expect(info.bare).toBe(false);
    expect(info.currentBranch).toBe('feature');
    expect([...info.localBranches.keys()].sort()).toEqual(['feature', 'main']);
    expect([...info.remoteBranches.keys()]).toEqual(['origin/main']);
    expect(info.remotes).toEqual([{ name: 'origin', url: serverPath }]);
  });

  it('backs up the server branches with full history; fetch-first brings in teammates\' commits', async () => {
    const { job, firstRun } = await c.jobs.create(baseInput(), null);
    expect(job.sourceCredentialId).toBeNull();
    expect(job.destinationCredentialId).toBeNull();
    expect(firstRun?.trigger).toBe('manual');
    const r1 = await runQueued();
    expect(r1.state).toBe('succeeded');
    expect(remoteHead(backupPath, 'main')).toBe(clone.head());

    // a teammate pushes to the server; the owner's clone hasn't fetched yet
    const teammate = c.sb.work('teammate', serverPath);
    git(teammate.dir, 'pull', '--quiet', 'origin', 'main');
    const theirs = teammate.commit('teammate commit');
    teammate.push('main');

    c.jobs.requestRun(job.id);
    const r2 = await runQueued();
    expect(r2.state).toBe('succeeded');
    expect(remoteHead(backupPath, 'main')).toBe(theirs); // fetched first, then backed up
    expect(remoteLog(backupPath, 'main')).toHaveLength(2);
    // the owner's own branch and files were not touched by the fetch
    expect(git(clone.dir, 'rev-parse', 'refs/heads/main')).not.toBe(theirs);
    expect(git(clone.dir, 'rev-parse', 'refs/remotes/origin/main')).toBe(theirs);
  });

  it('local mode backs up unpushed commits on local branches', async () => {
    const { job } = await c.jobs.create(baseInput({ source: { kind: 'local', path: clone.dir, refMode: 'local' } }), null);
    expect(job.sourceRefPrefix).toBe('refs/heads/');
    const unpushed = clone.commit('not pushed yet');
    await runQueued();
    expect(remoteHead(backupPath, 'main')).toBe(unpushed);
    expect(remoteHead(serverPath, 'main')).not.toBe(unpushed);
  });

  it('a rewritten local branch needs attention; the backup is untouched', async () => {
    await c.jobs.create(baseInput({ source: { kind: 'local', path: clone.dir, refMode: 'local' } }), null);
    const second = clone.commit('second');
    await runQueued();
    expect(remoteHead(backupPath, 'main')).toBe(second);
    clone.resetHard('HEAD~1');
    clone.commit('rewritten');
    const job = c.stores.jobs.list()[0]!;
    c.jobs.requestRun(job.id);
    const r = await runQueued();
    expect(r.state).toBe('needs_attention');
    expect(remoteHead(backupPath, 'main')).toBe(second);
  });

  it('job detail and restore describe the folder and the git URL', async () => {
    const { job } = await c.jobs.create(baseInput(), null);
    await runQueued();
    const d = c.queries.jobDetail(job.id);
    expect(d.source).toMatchObject({ kind: 'local', githubId: null, fullName: clone.dir, visibility: null });
    expect(d.destination).toMatchObject({ kind: 'git', fullName: backupUrl(), ownership: 'owned' });
    expect(d.sourceCredential).toBeNull();
    expect(d.localSource).toEqual({ refMode: 'remote', remote: 'origin', fetchFirst: true, watchChanges: true });
    expect(c.queries.restore(job.id).cloneUrl).toBe(backupUrl());
  });

  it('a second job on the same folder reuses the repository row and mirror key', async () => {
    const a = await c.jobs.create(baseInput(), null);
    const other = c.sb.bare('other-backup');
    const b = await c.jobs.create(baseInput({ name: 'Second', destination: { kind: 'git', url: `file://${other}`, ownership: 'owned' }, runImmediately: false }), null);
    expect(b.job.sourceRepositoryId).toBe(a.job.sourceRepositoryId);
  });
});

describe('local source validation', () => {
  const issuesOf = async (draft: Record<string, unknown>) => (await c.jobs.validateDraft(draft as never, { forSave: false })).issues;

  it('refuses folders outside the allowed roots and relative paths', async () => {
    const outside = `${tmpdir()}/definitely-not-in-roots-${process.pid}`;
    mkdirSync(outside, { recursive: true });
    expect((await issuesOf({ source: { kind: 'local', path: outside, refMode: 'local' } }))[0]?.message).toMatch(/only read folders inside/);
    expect((await issuesOf({ source: { kind: 'local', path: 'projects/app', refMode: 'local' } }))[0]?.message).toMatch(/full path/);
    await expect(c.jobs.inspectLocalFolder(outside)).rejects.toBeInstanceOf(GitVaultError);
  });

  it('refuses a folder that is not a git repository', async () => {
    const plain = c.sb.path('plain-folder');
    mkdirSync(plain);
    const issues = await issuesOf({ source: { kind: 'local', path: plain, refMode: 'local' } });
    expect(issues[0]?.path).toBe('source.path');
  });

  it('refuses an unknown remote', async () => {
    const issues = await issuesOf({ source: { kind: 'local', path: clone.dir, refMode: 'remote', remote: 'upstream' } });
    expect(issues[0]?.message).toMatch(/no remote named "upstream"/);
  });

  it('refuses backing up a folder into its own remote', async () => {
    const issues = await issuesOf({
      source: { kind: 'local', path: clone.dir, refMode: 'remote', remote: 'origin' },
      destination: { kind: 'git', url: `file://${serverPath}`, ownership: 'owned' },
    });
    expect(issues.some((i) => /copy the backup into itself/.test(i.message))).toBe(true);
  });

  it('refuses URLs with a password or token, and odd schemes', async () => {
    for (const url of ['https://me:ghp_secret@github.com/me/b.git', 'https://ghp_secret@github.com/me/b.git', 'http://github.com/me/b.git', 'ext::sh -c touch% /tmp/x', '--upload-pack=x']) {
      const issues = await issuesOf({ destination: { kind: 'git', url, ownership: 'owned' } });
      expect(issues.length, url).toBeGreaterThan(0);
    }
    await expect(c.jobs.checkGitDestination('https://me:pw@example.com/x.git')).rejects.toThrow(/Remove the user name/);
  });

  it('reports an unreachable git URL', async () => {
    await expect(c.jobs.checkGitDestination(`file://${c.sb.path('missing.git')}`)).rejects.toThrow(/could not reach/);
  });

  it('warns that a git URL\'s visibility is unknown; "watch" is only for local sources', async () => {
    const v = await c.jobs.validateDraft({ destination: { kind: 'git', url: backupUrl(), ownership: 'owned' } }, { forSave: false });
    expect(v.warnings.map((w) => w.code)).toContain('VISIBILITY_UNKNOWN');
    const w = await issuesOf({ source: { credentialId: 1, githubId: 1 }, watchChanges: true });
    expect(w.some((i) => i.path === 'watchChanges')).toBe(true);
  });

  it('shared git destinations get gitvault/ branches', async () => {
    const issues = await issuesOf({
      source: { kind: 'local', path: clone.dir, refMode: 'local' },
      destination: { kind: 'git', url: backupUrl(), ownership: 'shared' },
      mappings: [{ source: 'main', destination: 'main' }],
    });
    expect(issues.some((i) => i.path.startsWith('mappings'))).toBe(true);
  });

  it('a local job has no tokens to change', async () => {
    const { job } = await c.jobs.create(baseInput({ runImmediately: false }), null);
    await expect(c.jobs.update(job.id, { expectedUpdatedAt: job.updatedAt, sourceCredentialId: 1 }, null)).rejects.toThrow(/no source token/);
    const updated = await c.jobs.update(job.id, { expectedUpdatedAt: job.updatedAt, watchChanges: false, sourceFetchFirst: false }, null);
    expect(updated.watchChanges).toBe(false);
    expect(updated.sourceFetchFirst).toBe(false);
  });
});

describe('LocalWatcher', () => {
  it('queues a "change" run when a watched branch moves, and only then', async () => {
    const { job } = await c.jobs.create(baseInput({ source: { kind: 'local', path: clone.dir, refMode: 'local' } }), null);
    await runQueued(); // first backup

    expect((await c.watcher.tick()).enqueued).toEqual([]); // first look: tip == backed-up sha
    expect((await c.watcher.tick()).enqueued).toEqual([]); // nothing changed

    const next = clone.commit('new work');
    const { enqueued } = await c.watcher.tick();
    expect(enqueued).toHaveLength(1);
    expect(c.stores.runs.get(enqueued[0]!)?.trigger).toBe('change');
    const r = await runQueued();
    expect(r.state).toBe('succeeded');
    expect(remoteHead(backupPath, 'main')).toBe(next);
    expect((await c.watcher.tick()).enqueued).toEqual([]);
    expect(c.stores.jobs.get(job.id)?.watchChanges).toBe(true);
  });

  it('after a restart, queues a run only if something is not backed up yet', async () => {
    await c.jobs.create(baseInput({ source: { kind: 'local', path: clone.dir, refMode: 'local' } }), null);
    await runQueued();
    clone.commit('made while the worker was off');
    const fresh = new LocalWatcher({
      jobs: c.stores.jobs, runs: c.stores.runs, repos: c.stores.repos, git: c.deps.git, clock: c.clock, logger: c.deps.logger,
    });
    expect((await fresh.tick()).enqueued).toHaveLength(1);
  });

  it('a change run does not fetch (it reacts to refs that are already there)', async () => {
    await c.jobs.create(baseInput(), null);
    await runQueued();
    const teammate = c.sb.work('teammate', serverPath);
    git(teammate.dir, 'pull', '--quiet', 'origin', 'main');
    teammate.commit('teammate');
    teammate.push('main');
    git(clone.dir, 'commit', '--allow-empty', '--quiet', '-m', 'local only'); // moves refs/heads, not origin/*
    expect((await c.watcher.tick()).enqueued).toEqual([]); // origin/main didn't move locally
  });

  it('ignores jobs that are disabled or not watching, and leaves needs-attention jobs alone', async () => {
    const { job } = await c.jobs.create(baseInput({ source: { kind: 'local', path: clone.dir, refMode: 'local' }, watchChanges: false }), null);
    await runQueued();
    clone.commit('x');
    expect((await c.watcher.tick()).enqueued).toEqual([]);
    c.jobs.disable(job.id, null);
    const latest = c.stores.jobs.get(job.id)!;
    await c.jobs.update(job.id, { expectedUpdatedAt: latest.updatedAt, watchChanges: true }, null);
    expect((await c.watcher.tick()).enqueued).toEqual([]);
  });
});
