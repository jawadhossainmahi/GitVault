import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
  LC_ALL: 'C',
};

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** A sandbox with bare "remote" repos and working clones, all in one temp dir. */
export class GitSandbox {
  readonly root = mkdtempSync(join(tmpdir(), 'gitvault-test-'));
  private counter = 0;

  path(...parts: string[]): string {
    return join(this.root, ...parts);
  }

  bare(name: string): string {
    const p = this.path(`${name}.git`);
    mkdirSync(p, { recursive: true });
    git(p, 'init', '--bare', '--quiet', '-b', 'main');
    return p;
  }

  /** Working repo pushing to the given bare remote. */
  work(name: string, remote: string): WorkRepo {
    const p = this.path(`work-${name}`);
    mkdirSync(p, { recursive: true });
    git(p, 'init', '--quiet', '-b', 'main');
    git(p, 'remote', 'add', 'origin', remote);
    return new WorkRepo(p, () => ++this.counter);
  }

  cleanup(): void {
    rmSync(this.root, { recursive: true, force: true });
  }
}

export class WorkRepo {
  constructor(readonly dir: string, private readonly next: () => number) {}

  commit(message = `commit ${this.next()}`, files: Record<string, string> = {}): string {
    const entries = Object.keys(files).length > 0 ? files : { [`file-${this.next()}.txt`]: message };
    for (const [name, content] of Object.entries(entries)) {
      const full = join(this.dir, name);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
    git(this.dir, 'add', '-A');
    git(this.dir, 'commit', '--quiet', '-m', message);
    return this.head();
  }

  head(): string {
    return git(this.dir, 'rev-parse', 'HEAD');
  }

  checkout(branch: string, create = false): void {
    git(this.dir, 'checkout', '--quiet', ...(create ? ['-b'] : []), branch);
  }

  push(refspec: string, force = false): void {
    git(this.dir, 'push', '--quiet', ...(force ? ['--force'] : []), 'origin', refspec);
  }

  resetHard(ref: string): void {
    git(this.dir, 'reset', '--quiet', '--hard', ref);
  }
}

export function remoteHead(bare: string, branch: string): string | null {
  try {
    return git(bare, 'rev-parse', `refs/heads/${branch}`);
  } catch {
    return null;
  }
}

export function remoteLog(bare: string, branch: string): string[] {
  return git(bare, 'rev-list', `refs/heads/${branch}`).split('\n').filter(Boolean);
}
