import type { Sha, RepoRef } from '../domain/types';

export interface Clock {
  now(): Date;
}

export interface SecretCipher {
  readonly keyId: string;
  encrypt(plaintext: string, aad: string): string;
  decrypt(envelope: string, aad: string): string;
}

export interface PasswordHasher {
  hash(password: string): Promise<string>;
  verify(hash: string, password: string): Promise<boolean>;
}

export interface Logger {
  debug(msg: string, ctx?: object): void;
  info(msg: string, ctx?: object): void;
  warn(msg: string, ctx?: object): void;
  error(msg: string, ctx?: object): void;
  child(bindings: object): Logger;
}

export interface DiskSpace {
  freeBytes(path: string): Promise<number>;
}

// ---------- GitHub API ----------
export interface TokenInfo {
  login: string;
  userId: number;
  tokenType: 'fine-grained' | 'classic' | 'unknown';
  expiresAt: Date | null;
  scopes: string[] | null;
}

export interface RepoInfo {
  ref: RepoRef;
  visibility: 'public' | 'private' | 'internal';
  ownerType: 'User' | 'Organization';
  permissions: { pull: boolean; push: boolean; admin: boolean };
  defaultBranch: string | null;
  archived: boolean;
}

export interface RemoteBranch {
  name: string;
  sha: Sha;
}

export interface GitProvider {
  inspectToken(token: string): Promise<TokenInfo>;
  listRepositories(token: string): Promise<RepoInfo[]>;
  getRepository(token: string, owner: string, name: string): Promise<RepoInfo>;
  getRepositoryById(token: string, githubId: number): Promise<RepoInfo>;
  listBranches(token: string, repo: RepoRef): Promise<RemoteBranch[]>;
  cloneUrl(repo: RepoRef): string;
}

// ---------- Git CLI ----------
export interface GitAuth {
  username: string;
  password: string;
}

export type PushStatus = 'created' | 'fast-forwarded' | 'up-to-date' | 'rejected' | 'error';
export interface PushRefResult {
  dstRef: string;
  status: PushStatus;
  message: string | null;
}

/**
 * Everything the sync engine may do with git.
 * Deliberately has NO force and NO delete operation: what doesn't exist can't be called by mistake.
 */
export interface GitOps {
  ensureMirror(path: string): Promise<void>;
  lsRemoteHeads(url: string, auth: GitAuth | null): Promise<Map<string, Sha>>;
  fetch(mirror: string, url: string, auth: GitAuth | null, refspecs: string[]): Promise<void>;
  hasCommit(mirror: string, sha: Sha): Promise<boolean>;
  isAncestor(mirror: string, ancestor: Sha, descendant: Sha): Promise<boolean>;
  countCommits(mirror: string, from: Sha | null, to: Sha): Promise<number>;
  firstParentChain(mirror: string, from: Sha | null, to: Sha): Promise<Sha[]>;
  push(mirror: string, url: string, auth: GitAuth | null, updates: { sha: Sha; dstRef: string }[]): Promise<PushRefResult[]>;
  pathExistsAt(mirror: string, sha: Sha, path: string): Promise<boolean>;
  grepAt(mirror: string, sha: Sha, pattern: string, pathspecs: string[]): Promise<boolean>;
  fsck(mirror: string): Promise<{ ok: boolean; output: string }>;
  removeStaleLocks(mirror: string): Promise<number>;
}
