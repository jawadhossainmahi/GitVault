import { parseBranchName } from '../domain/branch-name';
import type { Ownership, RepoRef } from '../domain/types';
import { GitVaultError } from '../errors/gitvault-error';
import type { Clock, GitProvider, RemoteBranch, RepoInfo } from '../ports';
import type { CredentialService } from './credential-service';

export interface DiscoveredRepo extends RepoInfo {
  ownership: Ownership;
}
export interface DiscoveredBranch extends RemoteBranch {
  isDefault: boolean;
  selectable: boolean;
  reason: string | null;
}

interface CacheEntry<T> { value: T; at: Date }

/** Repo and branch discovery with a short in-memory cache (module design §6.3). */
export class DiscoveryService {
  private readonly cache = new Map<string, CacheEntry<unknown>>();

  constructor(
    private readonly deps: { provider: GitProvider; credentials: CredentialService; clock: Clock },
    private readonly ttl = { reposMs: 5 * 60_000, branchesMs: 60_000 },
  ) {}

  async listRepositories(credentialId: number, refresh = false): Promise<{ items: DiscoveredRepo[]; cachedAt: Date }> {
    const login = this.deps.credentials.get(credentialId).githubLogin;
    const entry = await this.cached(`repos:${credentialId}`, this.ttl.reposMs, refresh, () =>
      this.deps.provider.listRepositories(this.deps.credentials.reveal(credentialId)));
    return { items: entry.value.map((r) => ({ ...r, ownership: ownershipOf(r, login) })), cachedAt: entry.at };
  }

  async getRepository(credentialId: number, githubId: number): Promise<DiscoveredRepo> {
    const login = this.deps.credentials.get(credentialId).githubLogin;
    const info = await this.deps.provider.getRepositoryById(this.deps.credentials.reveal(credentialId), githubId);
    return { ...info, ownership: ownershipOf(info, login) };
  }

  async listBranches(credentialId: number, githubId: number, refresh = false): Promise<{ items: DiscoveredBranch[]; cachedAt: Date }> {
    const repo = await this.getRepository(credentialId, githubId);
    const entry = await this.cached(`branches:${credentialId}:${githubId}`, this.ttl.branchesMs, refresh, () =>
      this.deps.provider.listBranches(this.deps.credentials.reveal(credentialId), repo.ref));
    return {
      items: entry.value.map((b) => {
        const valid = parseBranchName(b.name);
        return { ...b, isDefault: b.name === repo.defaultBranch, selectable: valid.ok, reason: valid.ok ? null : valid.error.message };
      }),
      cachedAt: entry.at,
    };
  }

  /** FR-DISC-3: accepts https://github.com/owner/repo(.git), git@github.com:owner/repo.git or owner/repo. */
  async resolveUrl(credentialId: number, url: string): Promise<DiscoveredRepo> {
    const ref = parseGitHubUrl(url);
    if (!ref) throw GitVaultError.validation('Only github.com repositories are supported in this version.', [{ path: 'url', message: 'Use https://github.com/owner/repository' }]);
    const login = this.deps.credentials.get(credentialId).githubLogin;
    const info = await this.deps.provider.getRepository(this.deps.credentials.reveal(credentialId), ref.owner, ref.name);
    return { ...info, ownership: ownershipOf(info, login) };
  }

  invalidate(credentialId?: number): void {
    if (credentialId === undefined) {
      this.cache.clear();
      return;
    }
    for (const key of this.cache.keys()) if (key.split(':')[1] === String(credentialId)) this.cache.delete(key);
  }

  private async cached<T>(key: string, ttl: number, refresh: boolean, load: () => Promise<T>): Promise<CacheEntry<T>> {
    const now = this.deps.clock.now();
    const hit = this.cache.get(key) as CacheEntry<T> | undefined;
    if (!refresh && hit && now.getTime() - hit.at.getTime() < ttl) return hit;
    const entry = { value: await load(), at: now };
    this.cache.set(key, entry);
    if (this.cache.size > 500) this.cache.delete(this.cache.keys().next().value!);
    return entry;
  }
}

export function ownershipOf(repo: RepoInfo, credentialLogin: string): Ownership {
  return repo.ref.owner.toLowerCase() === credentialLogin.toLowerCase() ? 'owned' : 'shared';
}

export function parseGitHubUrl(input: string): Pick<RepoRef, 'owner' | 'name'> | null {
  const s = input.trim();
  const patterns = [
    /^https:\/\/(?:www\.)?github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/,
    /^git@github\.com:([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?$/,
    /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?$/,
  ];
  for (const re of patterns) {
    const m = re.exec(s);
    if (m && m[2] !== '.' && m[2] !== '..') return { owner: m[1]!, name: m[2]! };
  }
  return null;
}
