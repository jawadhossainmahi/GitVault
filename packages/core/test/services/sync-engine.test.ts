import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GitCliOps, writeAskpassScript } from '../../src/adapters/git/git-cli-ops';
import type { BranchName, Sha } from '../../src/domain/types';
import { GitVaultError } from '../../src/errors/gitvault-error';
import { silentLogger } from '../../src/logging/logger';
import type { GitAuth, GitOps, PushRefResult } from '../../src/ports';
import { SyncEngine, type SyncTask } from '../../src/services/sync-engine';
import type { GitTransfer, RunProgress } from '../../src/domain/run-progress';
import { git as sbGit, GitSandbox, remoteHead, remoteLog, type WorkRepo } from '../helpers/git-fixtures';

/**
 * Integration tests for every SRS §6 rule, using real git and local bare repos
 * that stand in for GitHub. These are the tests that prove GitVault never destroys history.
 */
const sb = new GitSandbox();
let git: GitCliOps;
let n = 0;

beforeAll(async () => {
  git = new GitCliOps({ askpassPath: await writeAskpassScript(sb.path('bin')), allowedProtocols: 'file', logger: silentLogger });
});
afterAll(() => sb.cleanup());

interface Fixture {
  src: string;
  dst: string;
  srcWork: WorkRepo;
  task: (mappings: [string, string][]) => SyncTask;
}

function fixture(): Fixture {
  const id = ++n;
  const src = sb.bare(`src${id}`);
  const dst = sb.bare(`dst${id}`);
  const srcWork = sb.work(`src${id}`, src);
  return {
    src, dst, srcWork,
    task: (mappings) => ({
      runId: id, jobId: id,
      mirrorPath: sb.path(`mirrors/${id}.git`),
      mirrorsRoot: sb.path('mirrors'),
      source: { url: src, auth: null, displayName: `src${id}` },
      destination: { url: dst, auth: null, displayName: `dst${id}` },
      mappings: mappings.map(([s, d]) => ({ source: s as BranchName, destination: d as BranchName })),
    }),
  };
}

const engine = (ops: GitOps = git) => new SyncEngine({ git: ops, logger: silentLogger }, { initialChunkCommits: 2 });

describe('SyncEngine: SRS §6 rules against real git', () => {
  it('rule 1: creates the destination branch with identical commit ids (FR-SYNC-2)', async () => {
    const f = fixture();
    f.srcWork.commit('a');
    f.srcWork.commit('b');
    f.srcWork.push('main');
    const steps: string[] = [];
    const out = await engine().execute(f.task([['main', 'main']]), (_l, m) => steps.push(m));

    expect(out.state).toBe('succeeded');
    expect(out.branches[0]).toMatchObject({ action: 'create', verified: true, commitsAdded: 2 });
    expect(remoteHead(f.dst, 'main')).toBe(f.srcWork.head());
    expect(remoteLog(f.dst, 'main')).toEqual(remoteLog(f.src, 'main')); // full history, same SHAs
    expect(steps.some((s) => s.includes('Verifying'))).toBe(true);
  });

  it('rule 2: second run with no changes is a verified noop (idempotent, NFR-REL-2)', async () => {
    const f = fixture();
    f.srcWork.commit();
    f.srcWork.push('main');
    await engine().execute(f.task([['main', 'main']]));
    const out = await engine().execute(f.task([['main', 'main']]));
    expect(out.state).toBe('succeeded');
    expect(out.branches[0]).toMatchObject({ action: 'noop', verified: true, commitsAdded: 0 });
  });

  it('rule 3: new source commits are fast-forwarded', async () => {
    const f = fixture();
    f.srcWork.commit();
    f.srcWork.push('main');
    await engine().execute(f.task([['main', 'main']]));
    f.srcWork.commit('new 1');
    f.srcWork.commit('new 2');
    f.srcWork.push('main');
    const out = await engine().execute(f.task([['main', 'main']]));
    expect(out.state).toBe('succeeded');
    expect(out.branches[0]).toMatchObject({ action: 'fast-forward', commitsAdded: 2, verified: true });
    expect(remoteHead(f.dst, 'main')).toBe(f.srcWork.head());
  });

  it('rule 4: destination ahead → needs attention, destination untouched', async () => {
    const f = fixture();
    f.srcWork.commit();
    f.srcWork.push('main');
    await engine().execute(f.task([['main', 'gitvault/main']]));
    // a teammate pushes directly to the backup branch
    const tm = sb.work(`tm${n}`, f.dst);
    tm.checkout('gitvault/main', true);
    require_git(tm, 'pull', '--quiet', 'origin', 'gitvault/main');
    tm.commit('teammate commit');
    tm.push('gitvault/main');
    const before = remoteHead(f.dst, 'gitvault/main');

    const out = await engine().execute(f.task([['main', 'gitvault/main']]));
    expect(out.state).toBe('needs_attention');
    expect(out.branches[0]).toMatchObject({ action: 'needs-attention', attentionReason: 'dst-ahead' });
    expect(remoteHead(f.dst, 'gitvault/main')).toBe(before);
  });

  it('rule 5: source force-pushed (history rewritten) → needs attention, old history kept', async () => {
    const f = fixture();
    const base = f.srcWork.commit('base');
    f.srcWork.commit('will be rewritten');
    f.srcWork.push('main');
    await engine().execute(f.task([['main', 'main']]));
    const backedUp = remoteHead(f.dst, 'main');

    f.srcWork.resetHard(base);
    f.srcWork.commit('rewritten history');
    f.srcWork.push('main', true); // force-push upstream

    const out = await engine().execute(f.task([['main', 'main']]));
    expect(out.state).toBe('needs_attention');
    expect(out.branches[0]).toMatchObject({ action: 'needs-attention', attentionReason: 'diverged' });
    expect(remoteHead(f.dst, 'main')).toBe(backedUp); // NOTHING lost
  });

  it('rule 6: source branch deleted → needs attention, backup kept', async () => {
    const f = fixture();
    f.srcWork.commit();
    f.srcWork.push('main');
    f.srcWork.checkout('feature', true);
    f.srcWork.commit('feature work');
    f.srcWork.push('feature');
    await engine().execute(f.task([['feature', 'feature']]));
    const backedUp = remoteHead(f.dst, 'feature');
    f.srcWork.push(':feature'); // delete upstream

    const out = await engine().execute(f.task([['feature', 'feature']]));
    expect(out.state).toBe('needs_attention');
    expect(out.branches[0]).toMatchObject({ action: 'needs-attention', attentionReason: 'source-missing' });
    expect(remoteHead(f.dst, 'feature')).toBe(backedUp);
  });

  it('mappings are independent: one needing attention does not block the others', async () => {
    const f = fixture();
    f.srcWork.commit();
    f.srcWork.push('main');
    const out = await engine().execute(f.task([['main', 'main'], ['missing', 'missing']]));
    expect(out.state).toBe('needs_attention');
    expect(out.branches.find((b) => b.sourceBranch === 'main')).toMatchObject({ action: 'create', verified: true });
    expect(remoteHead(f.dst, 'main')).toBe(f.srcWork.head());
  });

  it('race: someone pushes to the destination between our check and our push → diverged, not overwritten', async () => {
    const f = fixture();
    f.srcWork.commit();
    f.srcWork.push('main');
    await engine().execute(f.task([['main', 'main']]));
    f.srcWork.commit('new upstream work');
    f.srcWork.push('main');

    const intruder = sb.work(`intruder${n}`, f.dst);
    let intruderSha = '';
    const racing: GitOps = Object.assign(Object.create(git) as GitCliOps, {
      push: async (mirror: string, url: string, auth: GitAuth | null, updates: { sha: Sha; dstRef: string }[]) => {
        require_git(intruder, 'pull', '--quiet', 'origin', 'main');
        intruder.commit('sneaky concurrent commit');
        intruder.push('main');
        intruderSha = intruder.head();
        return git.push(mirror, url, auth, updates);
      },
    });
    const out = await engine(racing).execute(f.task([['main', 'main']]));
    expect(out.branches[0]).toMatchObject({ action: 'needs-attention', attentionReason: 'diverged' });
    expect(remoteHead(f.dst, 'main')).toBe(intruderSha);
  });

  it('detects Git LFS and submodules and warns (never reported as plain success)', async () => {
    const f = fixture();
    f.srcWork.commit('lfs', {
      '.gitattributes': '*.psd filter=lfs diff=lfs merge=lfs -text\n',
      '.gitmodules': '[submodule "lib"]\n\tpath = lib\n\turl = https://github.com/acme/lib.git\n',
    });
    f.srcWork.push('main');
    const out = await engine().execute(f.task([['main', 'main']]));
    expect(out.state).toBe('succeeded_with_warnings');
    expect(out.branches[0]!.warnings).toEqual(['LFS_DETECTED', 'SUBMODULES_DETECTED']);
  });

  it('detects LFS declared in a nested .gitattributes', async () => {
    const f = fixture();
    f.srcWork.commit('nested', { 'assets/.gitattributes': '*.bin filter=lfs -text\n' });
    f.srcWork.push('main');
    const out = await engine().execute(f.task([['main', 'main']]));
    expect(out.branches[0]!.warnings).toContain('LFS_DETECTED');
  });

  it('push too large → pushes the history in fast-forward chunks', async () => {
    const f = fixture();
    for (let i = 0; i < 9; i++) f.srcWork.commit(`c${i}`);
    f.srcWork.push('main');
    const pushedShas: string[] = [];
    const limited: GitOps = Object.assign(Object.create(git) as GitCliOps, {
      push: async (mirror: string, url: string, auth: GitAuth | null, updates: { sha: Sha; dstRef: string }[]): Promise<PushRefResult[]> => {
        const current = remoteHead(f.dst, 'main') as Sha | null;
        const count = await git.countCommits(mirror, current, updates[0]!.sha);
        if (count > 3) throw new GitVaultError('PUSH_TOO_LARGE', 'too large');
        pushedShas.push(updates[0]!.sha);
        return git.push(mirror, url, auth, updates);
      },
    });
    const out = await engine(limited).execute(f.task([['main', 'main']]));
    expect(out.state).toBe('succeeded');
    expect(pushedShas.length).toBeGreaterThan(2);
    expect(remoteHead(f.dst, 'main')).toBe(f.srcWork.head());
    expect(remoteLog(f.dst, 'main')).toEqual(remoteLog(f.src, 'main'));
  });

  it('protected branch rejection → branch error PROTECTED_BRANCH, not retryable', async () => {
    const f = fixture();
    f.srcWork.commit();
    f.srcWork.push('main');
    const protectedOps: GitOps = Object.assign(Object.create(git) as GitCliOps, {
      push: async (_m: string, _u: string, _a: GitAuth | null, updates: { sha: Sha; dstRef: string }[]) =>
        updates.map((u) => ({ dstRef: u.dstRef, status: 'rejected' as const, message: '[remote rejected] (protected branch hook declined)' })),
    });
    const out = await engine(protectedOps).execute(f.task([['main', 'main']]));
    expect(out.state).toBe('failed');
    expect(out.branches[0]!.error).toMatchObject({ category: 'PROTECTED_BRANCH', retryable: false });
  });

  it('verification mismatch → VERIFICATION_FAILED', async () => {
    const f = fixture();
    f.srcWork.commit();
    f.srcWork.push('main');
    let calls = 0;
    const lying: GitOps = Object.assign(Object.create(git) as GitCliOps, {
      lsRemoteHeads: async (url: string, auth: GitAuth | null) => {
        const heads = await git.lsRemoteHeads(url, auth);
        if (url === f.dst && ++calls === 2) heads.set('main', 'f'.repeat(40) as Sha);
        return heads;
      },
    });
    const out = await engine(lying).execute(f.task([['main', 'main']]));
    expect(out.state).toBe('failed');
    expect(out.branches[0]!.error?.category).toBe('VERIFICATION_FAILED');
  });

  it('run-level failure (source unreachable) → failed with a classified error, never throws', async () => {
    const f = fixture();
    const task = f.task([['main', 'main']]);
    task.source.url = sb.path('does-not-exist.git');
    const out = await engine().execute(task);
    expect(out.state).toBe('failed');
    expect(out.error).toBeInstanceOf(GitVaultError);
    expect(out.branches).toEqual([]);
  });

  it('refuses to run when disk space is low', async () => {
    const f = fixture();
    const e = new SyncEngine({ git, logger: silentLogger, disk: { freeBytes: async () => 10 } });
    const out = await e.execute(f.task([['main', 'main']]));
    expect(out.error?.category).toBe('DISK_FULL');
  });
});

/** Runs an extra git command inside a teammate/intruder working clone. */
function require_git(w: WorkRepo, ...args: string[]): string {
  return sbGit(w.dir, ...args);
}

describe('live progress', () => {
  it('reports each phase in order, with the branch being backed up', async () => {
    const f = fixture();
    f.srcWork.commit('a');
    f.srcWork.push('main');
    f.srcWork.checkout('dev', true);
    f.srcWork.commit('b');
    f.srcWork.push('dev');
    const seen: RunProgress[] = [];
    const out = await engine().execute(f.task([['main', 'main'], ['dev', 'dev']]), () => {}, (p) => seen.push(p));
    expect(out.state).toBe('succeeded');
    const phases = seen.map((p) => p.phase).filter((ph, i, a) => ph !== a[i - 1]);
    expect(phases).toEqual(['preparing', 'reading', 'fetching', 'pushing', 'verifying', 'inspecting']);
    expect(seen.filter((p) => p.phase === 'pushing' && !p.transfer).map((p) => `${p.branchIndex}/${p.branchTotal} ${p.branch}`))
      .toEqual(['1/2 main', '2/2 dev']);
  });

  it('a progress sink that throws never breaks a backup', async () => {
    const f = fixture();
    f.srcWork.commit();
    f.srcWork.push('main');
    const out = await engine().execute(f.task([['main', 'main']]), () => {}, () => { throw new Error('display broke'); });
    expect(out.state).toBe('succeeded');
  });

  it('git reports transfer progress over a real transport, and errors are still classified', async () => {
    const f = fixture();
    for (let i = 0; i < 20; i++) f.srcWork.commit(`c${i}`);
    f.srcWork.push('main');
    const mirror = sb.path('mirrors/progress.git');
    await git.ensureMirror(mirror);
    const events: GitTransfer[] = [];
    await git.fetch(mirror, `file://${f.src}`, null, ['+refs/heads/main:refs/vault/src/main'], (t) => events.push(t));
    expect(events.length).toBeGreaterThan(0);
    expect(events.some((t) => t.percent !== null)).toBe(true);
    // A failing fetch with progress on still raises a classified error, not a progress line.
    const err = await git.fetch(mirror, `file://${sb.path('missing.git')}`, null, ['+refs/heads/main:refs/vault/src/main'], () => {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitVaultError);
    expect((err as GitVaultError).message).not.toMatch(/Counting objects|Receiving objects/);
  });
});
