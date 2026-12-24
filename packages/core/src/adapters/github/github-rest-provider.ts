import { z } from 'zod';
import type { RepoRef, Sha } from '../../domain/types';
import { classifyHttpFailure } from '../../errors/classify-http';
import { GitVaultError } from '../../errors/gitvault-error';
import type { GitProvider, Logger, RemoteBranch, RepoInfo, TokenInfo } from '../../ports';

const API_VERSION = '2022-11-28';
const PAGE_SIZE = 100;
const MAX_PAGES = 50;

// Every GitHub response is parsed with zod: a changed field fails loudly here,
// not as `undefined` somewhere deep in the sync engine.
const userSchema = z.object({ login: z.string(), id: z.number().int() });
const repoSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  owner: z.object({ login: z.string(), type: z.string() }),
  private: z.boolean(),
  visibility: z.enum(['public', 'private', 'internal']).optional(),
  default_branch: z.string().nullable().optional(),
  archived: z.boolean().optional().default(false),
  permissions: z.object({ pull: z.boolean(), push: z.boolean(), admin: z.boolean() }).partial().optional(),
});
const branchSchema = z.object({ name: z.string(), commit: z.object({ sha: z.string() }) });

export interface GitHubRestProviderOptions {
  apiUrl?: string;
  webUrl?: string;
  logger: Logger;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/** GitHub REST adapter. Stateless: tokens are passed per call and never stored here. */
export class GitHubRestProvider implements GitProvider {
  private readonly apiUrl: string;
  private readonly webUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: GitHubRestProviderOptions) {
    this.apiUrl = (opts.apiUrl ?? 'https://api.github.com').replace(/\/$/, '');
    this.webUrl = (opts.webUrl ?? 'https://github.com').replace(/\/$/, '');
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async inspectToken(token: string): Promise<TokenInfo> {
    const res = await this.request(token, '/user');
    const user = parse(userSchema, await res.json(), 'user');
    const expiry = res.headers.get('github-authentication-token-expiration');
    const scopesHeader = res.headers.get('x-oauth-scopes');
    return {
      login: user.login,
      userId: user.id,
      tokenType: token.startsWith('github_pat_') ? 'fine-grained' : token.startsWith('ghp_') ? 'classic' : 'unknown',
      expiresAt: expiry ? parseExpiry(expiry) : null,
      scopes: scopesHeader === null ? null : scopesHeader.split(',').map((s) => s.trim()).filter(Boolean),
    };
  }

  async listRepositories(token: string): Promise<RepoInfo[]> {
    const items = await this.paginate(token, `/user/repos?affiliation=owner,collaborator,organization_member&sort=full_name&per_page=${PAGE_SIZE}`);
    return items.map((r) => toRepoInfo(parse(repoSchema, r, 'repository')));
  }

  async getRepository(token: string, owner: string, name: string): Promise<RepoInfo> {
    const res = await this.request(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`);
    return toRepoInfo(parse(repoSchema, await res.json(), 'repository'));
  }

  async getRepositoryById(token: string, githubId: number): Promise<RepoInfo> {
    const res = await this.request(token, `/repositories/${githubId}`);
    return toRepoInfo(parse(repoSchema, await res.json(), 'repository'));
  }

  async listBranches(token: string, repo: RepoRef): Promise<RemoteBranch[]> {
    const items = await this.paginate(token, `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/branches?per_page=${PAGE_SIZE}`);
    return items.map((b) => {
      const parsed = parse(branchSchema, b, 'branch');
      return { name: parsed.name, sha: parsed.commit.sha as Sha };
    });
  }

  cloneUrl(repo: RepoRef): string {
    return `${this.webUrl}/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}.git`;
  }

  // ---------------------------------------------------------------- internals

  private async paginate(token: string, firstPath: string): Promise<unknown[]> {
    const all: unknown[] = [];
    let url: string | null = `${this.apiUrl}${firstPath}`;
    for (let page = 0; url && page < MAX_PAGES; page++) {
      const res = await this.request(token, url);
      const body = await res.json();
      if (!Array.isArray(body)) throw new GitVaultError('INTERNAL', 'Unexpected response from GitHub (expected a list).');
      all.push(...body);
      url = nextLink(res.headers.get('link'));
    }
    return all;
  }

  private async request(token: string, pathOrUrl: string): Promise<Response> {
    const url = pathOrUrl.startsWith('http') ? pathOrUrl : `${this.apiUrl}${pathOrUrl}`;
    if (!url.startsWith(`${this.apiUrl}/`)) throw new GitVaultError('INTERNAL', 'Refusing to send the token to an unexpected host.');
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/vnd.github+json',
          'x-github-api-version': API_VERSION,
          'user-agent': 'GitVault',
        },
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'follow',
      });
    } catch (e) {
      const timedOut = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
      throw new GitVaultError(timedOut ? 'TIMEOUT' : 'NETWORK', timedOut ? 'GitHub did not respond in time.' : 'Could not reach GitHub.', { cause: e });
    }
    const remaining = res.headers.get('x-ratelimit-remaining');
    if (remaining !== null && Number(remaining) < 100) this.opts.logger.warn('GitHub API rate limit is low', { remaining: Number(remaining) });
    if (!res.ok) {
      let message: string | undefined;
      try {
        message = ((await res.json()) as { message?: string }).message;
      } catch {
        /* non-JSON error body */
      }
      throw classifyHttpFailure({ status: res.status, headers: res.headers, ...(message ? { bodyMessage: message } : {}) });
    }
    return res;
  }
}

function parse<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new GitVaultError('INTERNAL', `GitHub returned an unexpected ${what} format.`, { details: { issues: r.error.issues.slice(0, 3).map((i) => i.path.join('.')) } });
  return r.data;
}

function toRepoInfo(r: z.infer<typeof repoSchema>): RepoInfo {
  return {
    ref: { provider: 'github', githubId: r.id, owner: r.owner.login, name: r.name },
    visibility: r.visibility ?? (r.private ? 'private' : 'public'),
    ownerType: r.owner.type === 'Organization' ? 'Organization' : 'User',
    permissions: { pull: r.permissions?.pull ?? false, push: r.permissions?.push ?? false, admin: r.permissions?.admin ?? false },
    defaultBranch: r.default_branch ?? null,
    archived: r.archived,
  };
}

/** Parses `Link: <url>; rel="next", <url>; rel="last"`. */
export function nextLink(header: string | null): string | null {
  if (!header) return null;
  for (const part of header.split(',')) {
    const m = /<([^>]+)>;\s*rel="next"/.exec(part.trim());
    if (m) return m[1]!;
  }
  return null;
}

/** GitHub sends e.g. "2027-06-24 00:00:00 UTC" or "2027-06-24 00:00:00 +0600". */
export function parseExpiry(value: string): Date | null {
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) (UTC|[+-]\d{4})$/.exec(value.trim());
  if (!m) return null;
  const offset = m[3] === 'UTC' ? 'Z' : `${m[3]!.slice(0, 3)}:${m[3]!.slice(3)}`;
  const d = new Date(`${m[1]}T${m[2]}${offset}`);
  return Number.isNaN(d.getTime()) ? null : d;
}
