import type { RepoRef, Sha } from '../../src/domain/types';
import { GitVaultError } from '../../src/errors/gitvault-error';
import type { GitProvider, RemoteBranch, RepoInfo, TokenInfo } from '../../src/ports';
import { git } from './git-fixtures';

interface FakeRepo {
  info: RepoInfo;
  path: string; // local bare repo standing in for GitHub
  readers: Set<string>; // tokens with pull
  writers: Set<string>; // tokens with push
}

/** In-memory GitHub: tokens, repositories and permissions. Clone URLs point at local bare repos. */
export class FakeGitHub implements GitProvider {
  private tokens = new Map<string, TokenInfo>();
  private repos = new Map<number, FakeRepo>();
  calls = 0;

  addToken(token: string, login: string, userId: number, extra: Partial<TokenInfo> = {}): void {
    this.tokens.set(token, { login, userId, tokenType: 'fine-grained', expiresAt: null, scopes: null, ...extra });
  }

  addRepo(githubId: number, owner: string, name: string, path: string, opts: { visibility?: RepoInfo['visibility']; readers?: string[]; writers?: string[]; archived?: boolean } = {}): FakeRepo {
    const repo: FakeRepo = {
      info: {
        ref: { provider: 'github', githubId, owner, name },
        visibility: opts.visibility ?? 'private',
        ownerType: 'User',
        permissions: { pull: true, push: true, admin: false },
        defaultBranch: 'main',
        archived: opts.archived ?? false,
      },
      path,
      readers: new Set(opts.readers ?? []),
      writers: new Set(opts.writers ?? []),
    };
    this.repos.set(githubId, repo);
    return repo;
  }

  repo(githubId: number): FakeRepo {
    return this.repos.get(githubId)!;
  }

  private auth(token: string): TokenInfo {
    this.calls++;
    const t = this.tokens.get(token);
    if (!t) throw new GitVaultError('AUTH_INVALID', 'GitHub rejected the token.');
    return t;
  }

  private view(r: FakeRepo, token: string): RepoInfo {
    const pull = r.readers.has(token) || r.writers.has(token);
    if (!pull) throw new GitVaultError('REPO_NOT_FOUND', 'Not found.');
    return { ...r.info, permissions: { pull, push: r.writers.has(token), admin: false } };
  }

  async inspectToken(token: string) { return this.auth(token); }
  async listRepositories(token: string) {
    this.auth(token);
    return [...this.repos.values()].filter((r) => r.readers.has(token) || r.writers.has(token)).map((r) => this.view(r, token));
  }
  async getRepository(token: string, owner: string, name: string) {
    this.auth(token);
    const r = [...this.repos.values()].find((x) => x.info.ref.owner === owner && x.info.ref.name === name);
    if (!r) throw new GitVaultError('REPO_NOT_FOUND', 'Not found.');
    return this.view(r, token);
  }
  async getRepositoryById(token: string, id: number) {
    this.auth(token);
    const r = this.repos.get(id);
    if (!r) throw new GitVaultError('REPO_NOT_FOUND', 'Not found.');
    return this.view(r, token);
  }
  async listBranches(token: string, ref: RepoRef): Promise<RemoteBranch[]> {
    const r = this.repos.get(ref.githubId)!;
    this.view(r, token);
    let out = '';
    try {
      out = git(r.path, 'for-each-ref', '--format=%(refname:strip=2) %(objectname)', 'refs/heads');
    } catch { /* empty repo */ }
    return out.split('\n').filter(Boolean).map((l) => {
      const [name, sha] = l.split(' ');
      return { name: name!, sha: sha as Sha };
    });
  }
  cloneUrl(ref: RepoRef): string {
    return this.repos.get(ref.githubId)!.path;
  }
}
