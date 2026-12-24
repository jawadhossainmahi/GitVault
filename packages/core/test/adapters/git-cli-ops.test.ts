import { mkdtempSync, readFileSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertNoForce, assertSafeFetchRefspec, buildPushRefspec, GitCliOps, stripUrlCredentials, writeAskpassScript } from '../../src/adapters/git/git-cli-ops';
import { SYSTEM_AUTH } from '../../src/ports';
import { git as gitCmd } from '../helpers/git-fixtures';
import { parsePushPorcelain } from '../../src/adapters/git/porcelain';
import type { Sha } from '../../src/domain/types';
import { silentLogger } from '../../src/logging/logger';
import { GitSandbox, remoteHead } from '../helpers/git-fixtures';

const SHA = 'c'.repeat(40) as Sha;

describe('argument guards', () => {
  it('push refspecs are never forced or deleting', () => {
    expect(buildPushRefspec(SHA, 'refs/heads/main')).toBe(`${SHA}:refs/heads/main`);
    expect(() => buildPushRefspec(SHA, 'refs/tags/v1')).toThrow();
    expect(() => buildPushRefspec(SHA, 'refs/heads/a..b')).toThrow();
    expect(() => buildPushRefspec('nope' as Sha, 'refs/heads/main')).toThrow();
  });
  it.each([['-f'], ['--force'], ['--force-with-lease'], ['--delete'], ['--mirror'], ['--prune'], ['+abc:refs/heads/main'], [':refs/heads/main']])(
    'assertNoForce rejects %s', (bad) => expect(() => assertNoForce(['push', '--porcelain', '--', 'url', bad])).toThrow());
  it('fetch refspecs only write into refs/vault/', () => {
    expect(() => assertSafeFetchRefspec('+refs/heads/main:refs/vault/src/main')).not.toThrow();
    expect(() => assertSafeFetchRefspec('+refs/heads/main:refs/heads/main')).toThrow();
    expect(() => assertSafeFetchRefspec('+refs/heads/-x:refs/vault/src/-x')).toThrow();
    expect(() => assertSafeFetchRefspec('+refs/remotes/origin/main:refs/vault/src/main')).not.toThrow();
    expect(() => assertSafeFetchRefspec('+refs/remotes/origin/main:refs/remotes/origin/main')).toThrow();
  });
  it('strips credentials from remote URLs before showing them', () => {
    expect(stripUrlCredentials('https://me:ghp_abc123@github.com/a/b.git')).toBe('https://github.com/a/b.git');
    expect(stripUrlCredentials('https://x-access-token:tok@github.com/a/b')).toBe('https://github.com/a/b');
    expect(stripUrlCredentials('git@github.com:a/b.git')).toBe('git@github.com:a/b.git');
  });
});

describe('local clones (system auth)', () => {
  let sb: GitSandbox;
  let ops: GitCliOps;
  beforeAll(async () => {
    sb = new GitSandbox();
    ops = new GitCliOps({ askpassPath: await writeAskpassScript(join(sb.root, 'bin')), allowedProtocols: 'file', logger: silentLogger });
  });
  afterAll(() => sb.cleanup());

  it('reads local and remote-tracking refs, remotes (without credentials) and the current branch', async () => {
    const server = sb.bare('srv');
    const w = sb.work('w', server);
    const head = w.commit('one');
    w.push('main');
    gitCmd(w.dir, 'fetch', '--quiet', 'origin');
    gitCmd(w.dir, 'remote', 'add', 'leaky', 'https://me:ghp_secret@example.com/x.git');
    const info = await ops.inspectRepository(w.dir);
    expect(info.currentBranch).toBe('main');
    expect(info.localBranches.get('main')).toBe(head);
    expect(info.remoteBranches.get('origin/main')).toBe(head);
    expect(info.remotes.find((r) => r.name === 'leaky')?.url).toBe('https://example.com/x.git');
    expect(await ops.localRefs(w.dir, 'refs/remotes/origin/')).toEqual(new Map([['main', head]]));
    expect(await ops.lsRemoteHeads(w.dir, SYSTEM_AUTH, 'refs/remotes/origin/')).toEqual(new Map([['main', head]]));
  });

  it('fetchInRepository updates only remote-tracking refs; refuses odd remote names', async () => {
    const server = sb.bare('srv2');
    const w = sb.work('w2', server);
    const first = w.commit('one');
    w.push('main');
    const other = sb.work('other2', server);
    gitCmd(other.dir, 'pull', '--quiet', 'origin', 'main');
    const second = other.commit('two');
    other.push('main');
    await ops.fetchInRepository(w.dir, 'origin');
    expect(gitCmd(w.dir, 'rev-parse', 'refs/remotes/origin/main')).toBe(second);
    expect(gitCmd(w.dir, 'rev-parse', 'refs/heads/main')).toBe(first);
    await expect(ops.fetchInRepository(w.dir, '--upload-pack=x')).rejects.toThrow();
  });

  it('a plain folder is not a repository', async () => {
    await expect(ops.inspectRepository(sb.root)).rejects.toThrow();
  });
});

describe('parsePushPorcelain', () => {
  it('parses every flag', () => {
    const out = [
      'To https://github.com/a/b.git',
      `*\t${SHA}:refs/heads/new\t[new branch]`,
      ` \t${SHA}:refs/heads/ff\taaaa..bbbb`,
      `=\t${SHA}:refs/heads/same\t[up to date]`,
      `!\t${SHA}:refs/heads/main\t[rejected] (non-fast-forward)`,
      `!\t${SHA}:refs/heads/prot\t[remote rejected] (protected branch hook declined)`,
      'Done',
    ].join('\n');
    const p = parsePushPorcelain(out);
    expect(p.get('refs/heads/new')?.status).toBe('created');
    expect(p.get('refs/heads/ff')?.status).toBe('fast-forwarded');
    expect(p.get('refs/heads/same')?.status).toBe('up-to-date');
    expect(p.get('refs/heads/main')?.summary).toContain('non-fast-forward');
    expect(p.get('refs/heads/prot')?.summary).toContain('protected branch');
  });
});

describe('askpass + credential isolation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gitvault-askpass-'));
  const token = `github_pat_${'S3cr3t'.repeat(6)}`;

  it('askpass prints username/password from env only', async () => {
    const path = await writeAskpassScript(dir);
    const env = { PATH: process.env.PATH, GITVAULT_GIT_USERNAME: 'x-access-token', GITVAULT_GIT_PASSWORD: token };
    expect(execFileSync(path, ["Username for 'https://github.com': "], { env, encoding: 'utf8' })).toBe('x-access-token\n');
    expect(execFileSync(path, ["Password for 'https://x@github.com': "], { env, encoding: 'utf8' })).toBe(`${token}\n`);
  });

  it('the token is passed in the environment, never in git arguments', async () => {
    // A fake "git" that records its arguments and environment.
    const record = join(dir, 'record.txt');
    const fakeGit = join(dir, 'fake-git');
    writeFileSync(fakeGit, `#!/bin/sh\nprintf '%s\\n' "ARGS: $*" > "${record}"\nprintf 'ENVPASS: %s\\n' "$GITVAULT_GIT_PASSWORD" >> "${record}"\nprintf 'PROTO: %s\\n' "$GIT_ALLOW_PROTOCOL" >> "${record}"\nprintf 'OTHER: %s\\n' "$GITVAULT_UNRELATED_SECRET" >> "${record}"\n`);
    chmodSync(fakeGit, 0o755);
    process.env.GITVAULT_UNRELATED_SECRET = 'should-not-leak';
    const ops = new GitCliOps({ askpassPath: join(dir, 'git-askpass'), gitBinary: fakeGit, logger: silentLogger });
    await ops.lsRemoteHeads('https://github.com/a/b.git', { username: 'x-access-token', password: token });
    delete process.env.GITVAULT_UNRELATED_SECRET;

    const recorded = readFileSync(record, 'utf8');
    const args = recorded.split('\n')[0]!;
    expect(args).not.toContain(token);
    expect(args).toContain('credential.helper=');
    expect(args).toContain('core.hooksPath=/dev/null');
    expect(recorded).toContain(`ENVPASS: ${token}`);
    expect(recorded).toContain('PROTO: https');
    expect(recorded).toContain('OTHER: \n'); // parent env is not inherited
  });
});

describe('GitCliOps against real git (local bare repos)', () => {
  const sb = new GitSandbox();
  let ops: GitCliOps;
  let src: string;
  let mirror: string;

  beforeAll(async () => {
    ops = new GitCliOps({ askpassPath: await writeAskpassScript(sb.path('bin')), allowedProtocols: 'file', logger: silentLogger });
    src = sb.bare('src');
    const w = sb.work('src', src);
    w.commit('one');
    w.commit('two');
    w.push('main');
    mirror = sb.path('mirror.git');
  });
  afterAll(() => sb.cleanup());

  it('ensureMirror is idempotent', async () => {
    await ops.ensureMirror(mirror);
    await ops.ensureMirror(mirror);
    expect(existsSync(join(mirror, 'HEAD'))).toBe(true);
  });

  it('lsRemoteHeads, fetch, hasCommit, isAncestor, countCommits', async () => {
    const heads = await ops.lsRemoteHeads(src, null);
    const tip = heads.get('main')!;
    expect(tip).toBe(remoteHead(src, 'main'));
    expect(await ops.hasCommit(mirror, tip)).toBe(false);
    await ops.fetch(mirror, src, null, ['+refs/heads/main:refs/vault/src/main']);
    expect(await ops.hasCommit(mirror, tip)).toBe(true);
    expect(await ops.countCommits(mirror, null, tip)).toBe(2);
    const chain = await ops.firstParentChain(mirror, null, tip);
    expect(chain).toHaveLength(2);
    expect(await ops.isAncestor(mirror, chain[0]!, tip)).toBe(true);
    expect(await ops.isAncestor(mirror, tip, chain[0]!)).toBe(false);
  });

  it('refuses other transports (GIT_ALLOW_PROTOCOL)', async () => {
    const httpsOnly = new GitCliOps({ askpassPath: sb.path('bin/git-askpass'), allowedProtocols: 'https', logger: silentLogger });
    await expect(httpsOnly.lsRemoteHeads(src, null)).rejects.toThrow();
  });

  it('push creates a branch and reports statuses', async () => {
    const dst = sb.bare('dst-push');
    const tip = (await ops.lsRemoteHeads(src, null)).get('main')!;
    const [created] = await ops.push(mirror, dst, null, [{ sha: tip, dstRef: 'refs/heads/backup' }]);
    expect(created!.status).toBe('created');
    const [same] = await ops.push(mirror, dst, null, [{ sha: tip, dstRef: 'refs/heads/backup' }]);
    expect(same!.status).toBe('up-to-date');
    expect(remoteHead(dst, 'backup')).toBe(tip);
  });

  it('the remote itself rejects non-fast-forward pushes (defence layer 2)', async () => {
    const dst = sb.bare('dst-nff');
    const other = sb.work('other', dst);
    other.commit('unrelated');
    other.push('main');
    const tip = (await ops.lsRemoteHeads(src, null)).get('main')!;
    const [res] = await ops.push(mirror, dst, null, [{ sha: tip, dstRef: 'refs/heads/main' }]);
    expect(res!.status).toBe('rejected');
    expect(remoteHead(dst, 'main')).toBe(other.head()); // untouched
  });

  it('removeStaleLocks deletes leftover lock files', async () => {
    writeFileSync(join(mirror, 'packed-refs.lock'), '');
    expect(await ops.removeStaleLocks(mirror)).toBe(1);
  });

  it('fsck passes on a healthy mirror', async () => {
    expect((await ops.fsck(mirror)).ok).toBe(true);
  });
});

describe('nodeDiskSpace', () => {
  it('measures a folder that does not exist yet at its nearest existing parent (fresh install)', async () => {
    const { nodeDiskSpace } = await import('../../src/adapters/system');
    const free = await nodeDiskSpace.freeBytes('/tmp/gitvault-does-not-exist/mirrors/deeper');
    expect(free).toBeGreaterThan(0);
  });
});
