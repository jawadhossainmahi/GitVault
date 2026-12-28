import { spawn } from 'node:child_process';
import { chmod, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Sha } from '../../domain/types';
import { parseGitProgress, withoutProgressLines, type GitTransfer } from '../../domain/run-progress';
import { isSha } from '../../domain/types';
import { classifyGitFailure } from '../../errors/classify-git';
import { GitVaultError } from '../../errors/gitvault-error';
import { redact } from '../../logging/redact';
import { isSystemAuth, type GitAuth, type GitOps, type LocalRepositoryInfo, type Logger, type PushRefResult, type PushStatus } from '../../ports';
import { parsePushPorcelain } from './porcelain';

export interface GitCliOptions {
  /** Path of the askpass helper script (see writeAskpassScript). */
  askpassPath: string;
  /** Transports git may use. Production: "https". Tests use "file" for local bare repos. */
  allowedProtocols?: string;
  /** Transports for "use my git login" mode (local folders, HTTPS, SSH). Default "file:https:ssh". */
  systemAllowedProtocols?: string;
  gitBinary?: string;
  logger: Logger;
  timeouts?: Partial<{ remoteMs: number; transferMs: number; localMs: number }>;
  maxOutputBytes?: number;
}

interface RunExtra {
  auth?: GitAuth | null | undefined;
  maxOutputBytes?: number;
  /** Turns on parsing of git's --progress output (stderr). */
  onProgress?: ((t: GitTransfer) => void) | undefined;
}

interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
}

const ASKPASS_SCRIPT = `#!/bin/sh
# GitVault askpass helper: git runs this to ask for credentials.
# The values come from environment variables set only for that one git process,
# so tokens never appear in command lines, URLs or config files.
case "$1" in
  Username*) printf '%s\\n' "$GITVAULT_GIT_USERNAME" ;;
  *)         printf '%s\\n' "$GITVAULT_GIT_PASSWORD" ;;
esac
`;

/** Writes the askpass helper (mode 0700) and returns its path. */
export async function writeAskpassScript(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'git-askpass');
  await writeFile(path, ASKPASS_SCRIPT, { mode: 0o700 });
  await chmod(path, 0o700);
  return path;
}

/**
 * The only place in GitVault that runs git.
 *
 * Safety properties (module design §5.1):
 * - spawn() with an argument array, never a shell → no command injection
 * - credentials only via env → askpass; never in argv, URLs or .git/config
 * - host/user git config ignored, hooks disabled, transports restricted
 * - every command has a timeout; the whole process group is killed on timeout
 */
export class GitCliOps implements GitOps {
  private readonly git: string;
  private readonly timeouts: { remoteMs: number; transferMs: number; localMs: number };
  private readonly maxOutput: number;

  constructor(private readonly opts: GitCliOptions) {
    this.git = opts.gitBinary ?? 'git';
    this.timeouts = { remoteMs: 60_000, transferMs: 30 * 60_000, localMs: 120_000, ...opts.timeouts };
    this.maxOutput = opts.maxOutputBytes ?? 10 * 1024 * 1024;
  }

  // ---------------------------------------------------------------- public API

  async ensureMirror(path: string): Promise<void> {
    const isRepo = await stat(join(path, 'HEAD')).then(() => true, () => false);
    if (isRepo) return;
    await mkdir(path, { recursive: true, mode: 0o700 });
    await this.ok(['init', '--bare', '--quiet', path], 'init', this.timeouts.localMs);
  }

  async lsRemoteHeads(url: string, auth: GitAuth | null, refPrefix = 'refs/heads/'): Promise<Map<string, Sha>> {
    assertRefPrefix(refPrefix);
    const args = refPrefix === 'refs/heads/' ? ['ls-remote', '--heads', '--', url] : ['ls-remote', '--refs', '--', url, `${refPrefix}*`];
    const r = await this.ok(args, 'ls-remote', this.timeouts.remoteMs, { auth });
    return parseRefList(r.stdout, '\t', refPrefix);
  }

  async localRefs(repoPath: string, refPrefix: string): Promise<Map<string, Sha>> {
    assertRefPrefix(refPrefix);
    const r = await this.ok(['-C', repoPath, 'for-each-ref', '--format=%(objectname) %(refname)', '--', refPrefix], 'for-each-ref', this.timeouts.localMs);
    return parseRefList(r.stdout, ' ', refPrefix);
  }

  async fetchInRepository(repoPath: string, remote: string): Promise<void> {
    if (!/^[A-Za-z0-9._-]+$/.test(remote) || remote.startsWith('-')) throw new GitVaultError('VALIDATION', `"${remote}" is not a valid remote name.`);
    // No refspec: the remote's own configured refspec (refs/remotes/<remote>/*). No --prune: nothing is deleted.
    await this.ok(['-C', repoPath, 'fetch', '--no-tags', '--no-auto-gc', '--quiet', remote], 'fetch', this.timeouts.transferMs, { auth: { system: true } });
  }

  async inspectRepository(path: string): Promise<LocalRepositoryInfo> {
    const top = await this.run(['-C', path, 'rev-parse', '--is-bare-repository', '--show-toplevel'], this.timeouts.localMs);
    if (top.exitCode !== 0) {
      const dubious = /dubious ownership/i.test(top.stderr);
      throw new GitVaultError('VALIDATION', dubious
        ? 'This folder belongs to another user, so git refuses to use it ("dubious ownership").'
        : 'This folder is not a git repository.');
    }
    const [bareLine, topLevel] = top.stdout.trim().split('\n');
    const bare = bareLine === 'true';
    const repoPath = bare ? path : (topLevel ?? path);
    const head = await this.run(['-C', repoPath, 'symbolic-ref', '--quiet', '--short', 'HEAD'], this.timeouts.localMs);
    const remotesOut = await this.run(['-C', repoPath, 'config', '--get-regexp', '^remote\\..*\\.url$'], this.timeouts.localMs);
    const remotes = remotesOut.stdout.split('\n').map((l) => /^remote\.(.+)\.url (.+)$/.exec(l.trim())).filter((m): m is RegExpExecArray => !!m)
      .map((m) => ({ name: m[1]!, url: stripUrlCredentials(m[2]!) }));
    const localBranches = await this.localRefs(repoPath, 'refs/heads/');
    const remoteBranches = await this.localRefs(repoPath, 'refs/remotes/');
    for (const k of [...remoteBranches.keys()]) if (k.endsWith('/HEAD')) remoteBranches.delete(k);
    return { path: repoPath, bare, currentBranch: head.exitCode === 0 ? head.stdout.trim() : null, remotes, localBranches, remoteBranches };
  }

  async fetch(mirror: string, url: string, auth: GitAuth | null, refspecs: string[], onProgress?: (t: GitTransfer) => void): Promise<void> {
    if (refspecs.length === 0) return;
    for (const spec of refspecs) assertSafeFetchRefspec(spec);
    await this.ok(
      ['-C', mirror, 'fetch', '--no-tags', '--no-write-fetch-head', '--no-auto-gc', onProgress ? '--progress' : '--quiet', '--', url, ...refspecs],
      'fetch', this.timeouts.transferMs, { auth, onProgress },
    );
  }

  async hasCommit(mirror: string, sha: Sha): Promise<boolean> {
    assertSha(sha);
    const r = await this.run(['-C', mirror, 'cat-file', '-e', `${sha}^{commit}`], this.timeouts.localMs);
    return r.exitCode === 0;
  }

  async isAncestor(mirror: string, ancestor: Sha, descendant: Sha): Promise<boolean> {
    assertSha(ancestor);
    assertSha(descendant);
    const r = await this.run(['-C', mirror, 'merge-base', '--is-ancestor', ancestor, descendant], this.timeouts.localMs);
    if (r.exitCode === 0) return true;
    if (r.exitCode === 1) return false;
    throw this.fail(r, 'merge-base');
  }

  async countCommits(mirror: string, from: Sha | null, to: Sha): Promise<number> {
    const r = await this.ok(['-C', mirror, 'rev-list', '--count', ...this.range(from, to)], 'rev-list', this.timeouts.localMs);
    return Number.parseInt(r.stdout.trim(), 10);
  }

  async firstParentChain(mirror: string, from: Sha | null, to: Sha): Promise<Sha[]> {
    const r = await this.ok(
      ['-C', mirror, 'rev-list', '--first-parent', '--reverse', ...this.range(from, to)],
      'rev-list', this.timeouts.localMs, { maxOutputBytes: 256 * 1024 * 1024 },
    );
    return r.stdout.split('\n').map((s) => s.trim()).filter(isSha);
  }

  async push(mirror: string, url: string, auth: GitAuth | null, updates: { sha: Sha; dstRef: string }[], onProgress?: (t: GitTransfer) => void): Promise<PushRefResult[]> {
    if (updates.length === 0) return [];
    const refspecs = updates.map((u) => buildPushRefspec(u.sha, u.dstRef));
    const args = ['-C', mirror, 'push', '--porcelain', '--no-verify', ...(onProgress ? ['--progress'] : []), '--', url, ...refspecs];
    assertNoForce(args);
    const r = await this.run(args, this.timeouts.transferMs, { auth, onProgress });
    const parsed = parsePushPorcelain(r.stdout);

    const results: PushRefResult[] = updates.map((u) => {
      const p = parsed.get(u.dstRef);
      if (!p) return { dstRef: u.dstRef, status: 'error' as PushStatus, message: null };
      return { dstRef: u.dstRef, status: p.status, message: p.summary };
    });
    // If git failed before reporting any ref (auth, network, too large...), raise the classified error.
    if (r.exitCode !== 0 && parsed.size === 0) throw this.fail(r, 'push');
    // Attach stderr-derived detail to refs git couldn't report on.
    if (results.some((x) => x.status === 'error')) {
      const detail = redact(r.stderr).slice(-500) || null;
      for (const x of results) if (x.status === 'error') x.message = detail;
    }
    return results;
  }

  async pathExistsAt(mirror: string, sha: Sha, path: string): Promise<boolean> {
    assertSha(sha);
    const r = await this.run(['-C', mirror, 'cat-file', '-e', `${sha}:${path}`], this.timeouts.localMs);
    return r.exitCode === 0;
  }

  async grepAt(mirror: string, sha: Sha, pattern: string, pathspecs: string[]): Promise<boolean> {
    assertSha(sha);
    const r = await this.run(['-C', mirror, 'grep', '-l', '-F', '-e', pattern, sha, '--', ...pathspecs], this.timeouts.localMs);
    if (r.exitCode === 0) return true;
    if (r.exitCode === 1) return false;
    throw this.fail(r, 'grep');
  }

  async fsck(mirror: string): Promise<{ ok: boolean; output: string }> {
    const r = await this.run(['-C', mirror, 'fsck', '--no-dangling', '--connectivity-only', '--no-progress'], 30 * 60_000);
    return { ok: r.exitCode === 0, output: redact(`${r.stdout}\n${r.stderr}`).trim().slice(-2000) };
  }

  async removeStaleLocks(mirror: string): Promise<number> {
    let removed = 0;
    let entries: string[];
    try {
      entries = await readdir(mirror, { recursive: true });
    } catch {
      return 0;
    }
    for (const rel of entries) {
      if (rel.endsWith('.lock') && !rel.startsWith('objects')) {
        await rm(join(mirror, rel), { force: true });
        removed++;
      }
    }
    return removed;
  }

  // ---------------------------------------------------------------- internals

  private range(from: Sha | null, to: Sha): string[] {
    assertSha(to);
    if (from === null) return [to];
    assertSha(from);
    return [to, `^${from}`];
  }

  private async ok(args: string[], operation: string, timeoutMs: number, extra: RunExtra = {}): Promise<RunResult> {
    const r = await this.run(args, timeoutMs, extra);
    if (r.exitCode !== 0) throw this.fail(r, operation);
    return r;
  }

  private fail(r: RunResult, operation: string): GitVaultError {
    const e = classifyGitFailure({ exitCode: r.exitCode, stderr: r.stderr, timedOut: r.timedOut, operation });
    this.opts.logger.warn('git command failed', { operation, exitCode: r.exitCode, category: e.category, stderr: redact(r.stderr).slice(-1000) });
    return e;
  }

  private buildEnv(auth: GitAuth | null | undefined): NodeJS.ProcessEnv {
    if (isSystemAuth(auth)) return this.systemEnv();
    // Minimal environment: the parent's other variables (and any secrets in them) are not passed to git.
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: process.env.HOME ?? '/tmp',
      LC_ALL: 'C',
      LANG: 'C',
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ALLOW_PROTOCOL: this.opts.allowedProtocols ?? 'https',
      GIT_ASKPASS: this.opts.askpassPath,
      SSH_ASKPASS: this.opts.askpassPath,
      GIT_HTTP_LOW_SPEED_LIMIT: '1000', // abort transfers slower than 1 KB/s …
      GIT_HTTP_LOW_SPEED_TIME: '120', //   … for 2 minutes (stalled connection)
    };
    if (process.env.SSL_CERT_FILE) env.SSL_CERT_FILE = process.env.SSL_CERT_FILE;
    if (auth && !isSystemAuth(auth)) {
      env.GITVAULT_GIT_USERNAME = auth.username;
      env.GITVAULT_GIT_PASSWORD = auth.password;
    }
    return env;
  }

  /**
   * "Use my git login" mode: the owner's global/system git config and credential helpers apply, and the
   * variables SSH and credential managers need are passed through. Hooks stay disabled and prompts stay off.
   */
  private systemEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: process.env.HOME ?? '/tmp',
      LC_ALL: 'C',
      LANG: 'C',
      GIT_TERMINAL_PROMPT: '0',
      GIT_ALLOW_PROTOCOL: this.opts.systemAllowedProtocols ?? 'file:https:ssh',
      GIT_HTTP_LOW_SPEED_LIMIT: '1000',
      GIT_HTTP_LOW_SPEED_TIME: '120',
    };
    for (const k of SYSTEM_PASSTHROUGH) if (process.env[k] !== undefined) env[k] = process.env[k];
    return env;
  }

  private run(args: string[], timeoutMs: number, extra: RunExtra = {}): Promise<RunResult> {
    const base = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'protocol.version=2'];
    // Token mode empties the credential-helper list so only GitVault's askpass is used.
    const fullArgs = [...(isSystemAuth(extra.auth) ? [] : ['-c', 'credential.helper=']), ...base, ...args];
    const maxOutput = extra.maxOutputBytes ?? this.maxOutput;

    return new Promise((resolve, reject) => {
      const child = spawn(this.git, fullArgs, {
        env: this.buildEnv(extra.auth),
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        detached: true, // own process group, so a timeout kills git's helpers (git-remote-https) too
      });
      const out: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let size = 0;
      let timedOut = false;
      let overflow = false;

      const killGroup = (signal: NodeJS.Signals) => {
        try {
          if (child.pid) process.kill(-child.pid, signal);
        } catch {
          /* already gone */
        }
      };
      const timer = setTimeout(() => {
        timedOut = true;
        killGroup('SIGTERM');
        setTimeout(() => killGroup('SIGKILL'), 5_000).unref();
      }, timeoutMs);

      const collect = (bucket: Buffer[]) => (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxOutput) {
          if (!overflow) {
            overflow = true;
            killGroup('SIGKILL');
          }
          return;
        }
        bucket.push(chunk);
      };
      child.stdout.on('data', collect(out));
      child.stderr.on('data', collect(errChunks));
      // git redraws progress with \r: report each complete line as it arrives.
      let partial = '';
      const onProgress = extra.onProgress;
      if (onProgress) {
        child.stderr.on('data', (chunk: Buffer) => {
          const lines = (partial + chunk.toString('utf8')).split(/\r|\n/);
          partial = lines.pop() ?? '';
          for (const line of lines) {
            const t = parseGitProgress(line);
            if (t) { try { onProgress(t); } catch { /* display only */ } }
          }
        });
      }

      child.on('error', (e) => {
        clearTimeout(timer);
        reject(new GitVaultError('INTERNAL', 'Could not start git. Is it installed?', { cause: e }));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (overflow) {
          reject(new GitVaultError('INTERNAL', 'git produced more output than allowed and was stopped.'));
          return;
        }
        resolve({
          stdout: Buffer.concat(out).toString('utf8'),
          // Progress lines are noise for error messages and classification.
          stderr: onProgress ? withoutProgressLines(Buffer.concat(errChunks).toString('utf8')) : Buffer.concat(errChunks).toString('utf8'),
          exitCode: code,
          timedOut,
        });
      });
    });
  }
}

// ---------------------------------------------------------------- argument guards

function assertSha(sha: string): void {
  if (!isSha(sha)) throw new GitVaultError('INTERNAL', 'Invalid commit id passed to git.');
}

const SAFE_REF = /^refs\/(heads|vault)\/[^\s~^:?*[\\]+$/;

/** Environment variables passed to git in "use my git login" mode. */
const SYSTEM_PASSTHROUGH = [
  'USER', 'LOGNAME', 'SSH_AUTH_SOCK', 'GIT_SSH', 'GIT_SSH_COMMAND', 'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME',
  'DBUS_SESSION_BUS_ADDRESS', 'DISPLAY', 'WAYLAND_DISPLAY', 'SSL_CERT_FILE', 'GCM_CREDENTIAL_STORE',
];

/** Source branches may come from refs/heads/ or a remote-tracking namespace like refs/remotes/origin/. */
function assertRefPrefix(prefix: string): void {
  if (!/^refs\/(heads|remotes(\/[A-Za-z0-9._-]+)?)\/$/.test(prefix) || prefix.includes('..')) {
    throw new GitVaultError('INTERNAL', `Refusing unsafe ref prefix "${prefix}".`);
  }
}

/** "https://user:secret@host/x.git" → "https://host/x.git". SSH forms like "git@host:x.git" are kept. */
export function stripUrlCredentials(url: string): string {
  return redact(url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/i, '$1'));
}

function parseRefList(out: string, sep: string, prefix: string): Map<string, Sha> {
  const refs = new Map<string, Sha>();
  for (const line of out.split('\n')) {
    const t = line.trim();
    const i = t.indexOf(sep);
    if (i < 0) continue;
    const sha = t.slice(0, i);
    const ref = t.slice(i + 1);
    if (isSha(sha) && ref.startsWith(prefix) && !ref.endsWith('^{}')) refs.set(ref.slice(prefix.length), sha as Sha);
  }
  return refs;
}

/** Push refspecs are always "<sha>:refs/heads/<branch>". Never "+…", never empty source (= delete). */
export function buildPushRefspec(sha: Sha, dstRef: string): string {
  assertSha(sha);
  if (!dstRef.startsWith('refs/heads/') || !SAFE_REF.test(dstRef) || dstRef.includes('..')) {
    throw new GitVaultError('INTERNAL', `Refusing to push to unsafe ref "${dstRef}".`);
  }
  return `${sha}:${dstRef}`;
}

/**
 * Fetch refspecs write only into GitVault's private namespace refs/vault/… in the local mirror.
 * The leading "+" is allowed here: it updates the LOCAL CACHE so it mirrors the source exactly,
 * even after an upstream force-push. That is how divergence is detected. It never touches GitHub.
 */
export function assertSafeFetchRefspec(spec: string): void {
  const m = /^\+?refs\/(?:heads|remotes\/[A-Za-z0-9._-]+)\/([^:]+):refs\/vault\/([^:]+)$/.exec(spec);
  if (!m || m[1]!.startsWith('-') || m[1]!.includes('..') || m[2]!.includes('..')) {
    throw new GitVaultError('INTERNAL', `Refusing unsafe fetch refspec "${spec}".`);
  }
}

const FORBIDDEN_PUSH_ARGS = /^(-f|--force.*|--delete|-d|--mirror|--prune|--all|--tags)$/;

/** Last line of defence: a push argument list can never contain a destructive flag or "+" refspec. */
export function assertNoForce(args: string[]): void {
  const pushIdx = args.indexOf('push');
  for (const a of args.slice(pushIdx + 1)) {
    if (FORBIDDEN_PUSH_ARGS.test(a) || a.startsWith('+') || a.startsWith(':')) {
      throw new GitVaultError('INTERNAL', `Refusing destructive push argument "${a}".`);
    }
  }
}
