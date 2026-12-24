import { randomUUID } from 'node:crypto';
import type { CredentialRow, CredentialStore } from '../adapters/db/stores/credential-store';
import type { SystemStore } from '../adapters/db/stores/system-store';
import { GitVaultError } from '../errors/gitvault-error';
import type { Clock, GitProvider, SecretCipher, TokenInfo } from '../ports';

export interface CredentialView {
  id: number;
  label: string;
  githubLogin: string;
  githubUserId: number;
  tokenType: 'fine-grained' | 'classic' | 'unknown';
  tokenLast4: string;
  scopes: string[] | null;
  expiresAt: Date | null;
  expiringSoon: boolean;
  expired: boolean;
  lastValidatedAt: Date;
  usedByJobs: number;
  createdAt: Date;
  updatedAt: Date;
}

const DAY = 86_400_000;
const aadFor = (publicId: string) => `credential:${publicId}`;

export function sanitizeToken(raw: string): string {
  const token = raw.trim();
  if (token.length < 20 || token.length > 512 || /\s/.test(token)) {
    throw GitVaultError.validation('That does not look like a GitHub token.', [{ path: 'token', message: 'Paste the full token without spaces.' }]);
  }
  return token;
}

/** Stores GitHub tokens encrypted; only ever returns masked views (module design §6.2). */
export class CredentialService {
  constructor(
    private readonly deps: { store: CredentialStore; system: SystemStore; cipher: SecretCipher; provider: GitProvider; clock: Clock },
    private readonly expiryWarningDays: () => number = () => 14,
  ) {}

  async add(input: { label: string; token: string }, ip: string | null): Promise<CredentialView> {
    const label = input.label.trim();
    const token = sanitizeToken(input.token);
    if (this.deps.store.getByLabel(label)) {
      throw new GitVaultError('CONFLICT', `A credential named "${label}" already exists.`, { fields: [{ path: 'label', message: 'Choose a different label.' }] });
    }
    const info = await this.deps.provider.inspectToken(token); // nothing is stored if GitHub rejects it
    const now = this.deps.clock.now();
    const publicId = randomUUID();
    const row = this.deps.store.insert({
      publicId, label, provider: 'github',
      ...this.infoColumns(info),
      tokenCiphertext: this.deps.cipher.encrypt(token, aadFor(publicId)),
      keyId: this.deps.cipher.keyId,
      tokenLast4: token.slice(-4),
      lastValidatedAt: now, createdAt: now, updatedAt: now,
    });
    this.deps.system.audit({ at: now, action: 'credential.add', targetType: 'credential', targetId: row.id, ip, details: { label, login: info.login, type: info.tokenType } });
    return this.view(row, 0);
  }

  async rotate(id: number, rawToken: string, confirmIdentityChange: boolean, ip: string | null): Promise<{ view: CredentialView; identityChanged: boolean }> {
    const row = this.require(id);
    const token = sanitizeToken(rawToken);
    const info = await this.deps.provider.inspectToken(token);
    const identityChanged = info.userId !== row.githubUserId;
    if (identityChanged && !confirmIdentityChange) {
      throw new GitVaultError('CONFLICT', `The new token belongs to ${info.login}, not ${row.githubLogin}.`, {
        details: { reason: 'IDENTITY_CHANGE', currentLogin: row.githubLogin, newLogin: info.login },
      });
    }
    const now = this.deps.clock.now();
    const updated = this.deps.store.update(id, {
      ...this.infoColumns(info),
      tokenCiphertext: this.deps.cipher.encrypt(token, aadFor(row.publicId)),
      keyId: this.deps.cipher.keyId,
      tokenLast4: token.slice(-4),
      lastValidatedAt: now, updatedAt: now,
    });
    this.deps.system.audit({ at: now, action: 'credential.rotate', targetType: 'credential', targetId: id, ip, details: { login: info.login, identityChanged } });
    return { view: this.view(updated, this.usage(id)), identityChanged };
  }

  async revalidate(id: number): Promise<CredentialView> {
    const row = this.require(id);
    const info = await this.deps.provider.inspectToken(this.reveal(id));
    const now = this.deps.clock.now();
    const updated = this.deps.store.update(id, { ...this.infoColumns(info), lastValidatedAt: now, updatedAt: now });
    if (info.userId !== row.githubUserId) {
      this.deps.system.audit({ at: now, action: 'credential.identity_changed', targetType: 'credential', targetId: id, details: { from: row.githubLogin, to: info.login } });
    }
    return this.view(updated, this.usage(id));
  }

  rename(id: number, label: string, expectedUpdatedAt: Date): CredentialView {
    const row = this.require(id);
    assertFresh(row.updatedAt, expectedUpdatedAt);
    const trimmed = label.trim();
    const other = this.deps.store.getByLabel(trimmed);
    if (other && other.id !== id) throw new GitVaultError('CONFLICT', `A credential named "${trimmed}" already exists.`, { fields: [{ path: 'label', message: 'Choose a different label.' }] });
    return this.view(this.deps.store.update(id, { label: trimmed, updatedAt: this.deps.clock.now() }), this.usage(id));
  }

  remove(id: number, ip: string | null): void {
    this.require(id);
    const jobs = this.deps.store.jobsUsing(id);
    if (jobs.length > 0) {
      throw new GitVaultError('CONFLICT', 'This credential is used by jobs. Change or delete those jobs first.', { details: { reason: 'IN_USE', jobs } });
    }
    this.deps.store.delete(id);
    this.deps.system.audit({ at: this.deps.clock.now(), action: 'credential.delete', targetType: 'credential', targetId: id, ip });
  }

  list(): CredentialView[] {
    return this.deps.store.list().map((r) => this.view(r, r.usedByJobs));
  }

  get(id: number): CredentialView {
    return this.view(this.require(id), this.usage(id));
  }

  /** Plaintext token for internal use (sync, discovery). Never exposed over HTTP. */
  reveal(id: number): string {
    const row = this.require(id);
    return this.deps.cipher.decrypt(row.tokenCiphertext, aadFor(row.publicId));
  }

  private usage(id: number): number {
    return this.deps.store.jobsUsing(id).filter((j) => !j.archived).length;
  }

  private require(id: number): CredentialRow {
    const row = this.deps.store.get(id);
    if (!row) throw new GitVaultError('NOT_FOUND', 'Credential not found.');
    return row;
  }

  private infoColumns(info: TokenInfo) {
    return {
      githubLogin: info.login, githubUserId: info.userId, tokenType: info.tokenType,
      scopes: info.scopes ? info.scopes.join(',') : null, expiresAt: info.expiresAt,
    };
  }

  private view(r: CredentialRow, usedByJobs: number): CredentialView {
    const now = this.deps.clock.now().getTime();
    const exp = r.expiresAt?.getTime() ?? null;
    return {
      id: r.id, label: r.label, githubLogin: r.githubLogin, githubUserId: r.githubUserId, tokenType: r.tokenType,
      tokenLast4: r.tokenLast4, scopes: r.scopes ? r.scopes.split(',') : null, expiresAt: r.expiresAt,
      expired: exp !== null && exp <= now,
      expiringSoon: exp !== null && exp > now && exp - now <= this.expiryWarningDays() * DAY,
      lastValidatedAt: r.lastValidatedAt, usedByJobs, createdAt: r.createdAt, updatedAt: r.updatedAt,
    };
  }
}

/** Optimistic concurrency (API contract §2.3). */
export function assertFresh(actual: Date, expected: Date): void {
  if (actual.getTime() !== expected.getTime()) {
    throw new GitVaultError('CONFLICT', 'This item was changed elsewhere. Reload and try again.', { details: { reason: 'STALE' } });
  }
}
