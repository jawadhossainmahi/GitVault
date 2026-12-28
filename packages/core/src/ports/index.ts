import type { Sha, RepoRef } from '../domain/types';
import type { GitTransfer } from '../domain/run-progress';

export interface Clock {
  now(): Date;
}

export interface SecretCipher {
  readonly keyId: string;
  encrypt(plaintext: string, aad: string): string;
  decrypt(envelope: string, aad: string): string;
  /** A 32-byte subkey of the current master key for another purpose (HKDF-SHA256, `info` names the purpose). */
  deriveKey(info: string): Buffer;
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
/** A token sent to git through the askpass helper. */
export interface TokenAuth {
  username: string;
  password: string;
}
/**
 * Use the owner's own git login (SSH agent/keys, credential manager, global git config),
 * exactly as their own `git push` would. No secret is stored by GitVault.
 */
export interface SystemAuth {
  system: true;
}
export type GitAuth = TokenAuth | SystemAuth;
export const SYSTEM_AUTH: SystemAuth = { system: true };
export const isSystemAuth = (a: GitAuth | null | undefined): a is SystemAuth => !!a && 'system' in a;

export interface LocalRepositoryInfo {
  /** Absolute path of the working tree (or the bare repo). */
  path: string;
  bare: boolean;
  currentBranch: string | null;
  remotes: { name: string; url: string }[];
  localBranches: Map<string, Sha>;
  /** "origin/main" → sha (symbolic refs like origin/HEAD are left out). */
  remoteBranches: Map<string, Sha>;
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
  /** Branches of a remote (or local path). `refPrefix` defaults to "refs/heads/"; keys are names without it. */
  lsRemoteHeads(url: string, auth: GitAuth | null, refPrefix?: string): Promise<Map<string, Sha>>;
  /** Refs under `refPrefix` of a repository on this computer (no network). */
  localRefs(repoPath: string, refPrefix: string): Promise<Map<string, Sha>>;
  /** Runs `git fetch <remote>` inside the owner's own clone (updates only its remote-tracking refs). */
  fetchInRepository(repoPath: string, remote: string): Promise<void>;
  /** Branches and remotes of a repository on this computer; throws VALIDATION if it isn't one. */
  inspectRepository(path: string): Promise<LocalRepositoryInfo>;
  /** `onProgress` receives git's own transfer progress (Receiving objects 45% ...) while it runs. */
  fetch(mirror: string, url: string, auth: GitAuth | null, refspecs: string[], onProgress?: (t: GitTransfer) => void): Promise<void>;
  hasCommit(mirror: string, sha: Sha): Promise<boolean>;
  isAncestor(mirror: string, ancestor: Sha, descendant: Sha): Promise<boolean>;
  countCommits(mirror: string, from: Sha | null, to: Sha): Promise<number>;
  firstParentChain(mirror: string, from: Sha | null, to: Sha): Promise<Sha[]>;
  push(mirror: string, url: string, auth: GitAuth | null, updates: { sha: Sha; dstRef: string }[], onProgress?: (t: GitTransfer) => void): Promise<PushRefResult[]>;
  pathExistsAt(mirror: string, sha: Sha, path: string): Promise<boolean>;
  grepAt(mirror: string, sha: Sha, pattern: string, pathspecs: string[]): Promise<boolean>;
  fsck(mirror: string): Promise<{ ok: boolean; output: string }>;
  removeStaleLocks(mirror: string): Promise<number>;
}
