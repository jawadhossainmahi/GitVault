import { spawn } from 'node:child_process';
import { chmod, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Sha } from '../../domain/types';
import { isSha } from '../../domain/types';
import { classifyGitFailure } from '../../errors/classify-git';
import { GitVaultError } from '../../errors/gitvault-error';
import { redact } from '../../logging/redact';
import type { GitAuth, GitOps, Logger, PushRefResult, PushStatus } from '../../ports';
import { parsePushPorcelain } from './porcelain';

export interface GitCliOptions {
  /** Path of the askpass helper script (see writeAskpassScript). */
  askpassPath: string;
  /** Transports git may use. Production: "https". Tests use "file" for local bare repos. */
  allowedProtocols?: string;
  gitBinary?: string;
  logger: Logger;
  timeouts?: Partial<{ remoteMs: number; transferMs: number; localMs: number }>;
  maxOutputBytes?: number;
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

  async lsRemoteHeads(url: string, auth: GitAuth | null): Promise<Map<string, Sha>> {
    const r = await this.ok(['ls-remote', '--heads', '--', url], 'ls-remote', this.timeouts.remoteMs, { auth });
    const heads = new Map<string, Sha>();
    for (const line of r.stdout.split('\n')) {
      const m = /^([0-9a-f]{40}|[0-9a-f]{64})\trefs\/heads\/(.+)$/.exec(line.trim());
      if (m) heads.set(m[2]!, m[1] as Sha);
    }
    return heads;
  }

  async fetch(mirror: string, url: string, auth: GitAuth | null, refspecs: string[]): Promise<void> {
    if (refspecs.length === 0) return;
    for (const spec of refspecs) assertSafeFetchRefspec(spec);
    await this.ok(
      ['-C', mirror, 'fetch', '--no-tags', '--no-write-fetch-head', '--no-auto-gc', '--quiet', '--', url, ...refspecs],
      'fetch', this.timeouts.transferMs, { auth },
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

  async push(mirror: string, url: string, auth: GitAuth | null, updates: { sha: Sha; dstRef: string }[]): Promise<PushRefResult[]> {
    if (updates.length === 0) return [];
    const refspecs = updates.map((u) => buildPushRefspec(u.sha, u.dstRef));
    const args = ['-C', mirror, 'push', '--porcelain', '--no-verify', '--', url, ...refspecs];
    assertNoForce(args);
    const r = await this.run(args, this.timeouts.transferMs, { auth });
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

  private async ok(args: string[], operation: string, timeoutMs: number, extra: { auth?: GitAuth | null; maxOutputBytes?: number } = {}): Promise<RunResult> {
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
    if (auth) {
      env.GITVAULT_GIT_USERNAME = auth.username;
      env.GITVAULT_GIT_PASSWORD = auth.password;
    }
    return env;
  }

  private run(args: string[], timeoutMs: number, extra: { auth?: GitAuth | null; maxOutputBytes?: number } = {}): Promise<RunResult> {
    const fullArgs = ['-c', 'credential.helper=', '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.version=2', ...args];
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
          stderr: Buffer.concat(errChunks).toString('utf8'),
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
  const m = /^\+?refs\/heads\/([^:]+):refs\/vault\/([^:]+)$/.exec(spec);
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
