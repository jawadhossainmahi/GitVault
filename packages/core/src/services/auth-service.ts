import { createHash, randomBytes } from 'node:crypto';
import type { AuthStore, SessionRow } from '../adapters/db/stores/auth-store';
import type { SystemStore } from '../adapters/db/stores/system-store';
import { GitVaultError } from '../errors/gitvault-error';
import type { Clock, PasswordHasher } from '../ports';

export interface AuthConfig {
  sessionIdleMs: number; // default 12 h
  sessionAbsoluteMs: number; // default 7 d
  maxFailures: number; // default 5
  lockoutMs: number; // default 15 min
}

export const DEFAULT_AUTH_CONFIG: AuthConfig = {
  sessionIdleMs: 12 * 3_600_000,
  sessionAbsoluteMs: 7 * 24 * 3_600_000,
  maxFailures: 5,
  lockoutMs: 15 * 60_000,
};

export interface Session {
  id: number;
  username: string;
  expiresAt: Date;
}

const TOUCH_INTERVAL_MS = 60_000;
export const MIN_PASSWORD_LENGTH = 12;

export const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');

/**
 * Single-owner authentication (module design §6.1).
 * Only SHA-256(session token) is stored, so a copied database cannot be used to log in.
 */
export class AuthService {
  private dummyHash: Promise<string> | null = null;

  constructor(
    private readonly deps: { store: AuthStore; system: SystemStore; hasher: PasswordHasher; clock: Clock },
    private readonly config: AuthConfig = DEFAULT_AUTH_CONFIG,
  ) {}

  isSetupComplete(): boolean {
    return this.deps.store.getOwner() !== undefined;
  }

  async setupOwner(username: string, password: string, ip: string | null): Promise<{ token: string; session: Session }> {
    if (this.isSetupComplete()) throw new GitVaultError('CONFLICT', 'GitVault is already set up.', { details: { reason: 'SETUP_DONE' } });
    validateNewPassword(username, password);
    const now = this.deps.clock.now();
    this.deps.store.createOwner(username.trim(), await this.deps.hasher.hash(password), now);
    this.deps.system.audit({ at: now, action: 'auth.setup', ip });
    return this.createSession(username.trim(), ip, null);
  }

  async login(username: string, password: string, ip: string, userAgent: string | null): Promise<{ token: string; session: Session }> {
    const now = this.deps.clock.now();
    const failures = this.deps.store.recentFailures(ip, new Date(now.getTime() - this.config.lockoutMs));
    if (failures.count >= this.config.maxFailures) {
      const retryAfter = new Date((failures.oldest?.getTime() ?? now.getTime()) + this.config.lockoutMs);
      throw new GitVaultError('RATE_LIMITED', 'Too many failed attempts. Try again later.', { retryAfter, details: { retryAfter: retryAfter.toISOString(), reason: 'LOGIN_LOCKED' } });
    }
    const owner = this.deps.store.getOwner();
    // Always run a hash verification so response time doesn't reveal whether the username exists.
    const valid = owner && owner.username === username
      ? await this.deps.hasher.verify(owner.passwordHash, password)
      : (await this.deps.hasher.verify(await this.getDummyHash(), password), false);

    this.deps.store.recordLoginAttempt(ip, username, valid, now);
    if (!valid || !owner) {
      this.deps.system.audit({ at: now, action: 'auth.login_failed', ip, details: { username: username.slice(0, 64) } });
      throw new GitVaultError('VALIDATION', 'Invalid username or password.', { details: { reason: 'BAD_CREDENTIALS' } });
    }
    this.deps.store.clearFailures(ip);
    this.deps.system.audit({ at: now, action: 'auth.login', ip });
    return this.createSession(owner.username, ip, userAgent);
  }

  /** Validates a session cookie value. Refreshes the idle timer at most once a minute. */
  validateSession(token: string | undefined): Session | null {
    if (!token || token.length > 200) return null;
    const row = this.deps.store.findSession(hashToken(token));
    if (!row) return null;
    const now = this.deps.clock.now();
    if (row.absoluteExpiresAt <= now || row.idleExpiresAt <= now) {
      this.deps.store.deleteSession(row.id);
      return null;
    }
    if (now.getTime() - row.lastSeenAt.getTime() > TOUCH_INTERVAL_MS) {
      const idle = new Date(Math.min(now.getTime() + this.config.sessionIdleMs, row.absoluteExpiresAt.getTime()));
      this.deps.store.touchSession(row.id, now, idle);
      return this.toSession(row, idle);
    }
    return this.toSession(row, row.idleExpiresAt);
  }

  logout(token: string | undefined, ip: string | null): void {
    if (!token) return;
    const row = this.deps.store.findSession(hashToken(token));
    if (row) {
      this.deps.store.deleteSession(row.id);
      this.deps.system.audit({ at: this.deps.clock.now(), action: 'auth.logout', ip });
    }
  }

  /** Verifies the password without creating a session (re-authentication for sensitive actions). */
  async verifyPassword(password: string, ip: string): Promise<boolean> {
    const owner = this.deps.store.getOwner();
    const now = this.deps.clock.now();
    const failures = this.deps.store.recentFailures(ip, new Date(now.getTime() - this.config.lockoutMs));
    if (failures.count >= this.config.maxFailures) throw new GitVaultError('RATE_LIMITED', 'Too many failed attempts. Try again later.', { details: { reason: 'LOGIN_LOCKED' } });
    const ok = owner ? await this.deps.hasher.verify(owner.passwordHash, password) : false;
    this.deps.store.recordLoginAttempt(ip, owner?.username ?? null, ok, now);
    return ok;
  }

  async changePassword(currentToken: string, current: string, next: string, ip: string): Promise<{ token: string; session: Session }> {
    const owner = this.deps.store.getOwner();
    if (!owner) throw new GitVaultError('CONFLICT', 'GitVault is not set up yet.');
    if (!(await this.verifyPassword(current, ip))) {
      throw GitVaultError.validation('Current password is incorrect.', [{ path: 'currentPassword', message: 'Current password is incorrect.' }]);
    }
    validateNewPassword(owner.username, next, 'newPassword');
    const now = this.deps.clock.now();
    this.deps.store.updatePassword(await this.deps.hasher.hash(next), now);
    this.logoutAllInternal(currentToken);
    this.deps.system.audit({ at: now, action: 'auth.password_changed', ip });
    return this.createSession(owner.username, ip, null);
  }

  cleanup(): number {
    return this.deps.store.deleteExpiredSessions(this.deps.clock.now());
  }

  private logoutAllInternal(_currentToken: string): void {
    this.deps.store.deleteSessionsExcept(null); // session rotation: every old session ends
  }

  private createSession(username: string, ip: string | null, userAgent: string | null): { token: string; session: Session } {
    const now = this.deps.clock.now();
    const token = randomBytes(32).toString('base64url');
    const absolute = new Date(now.getTime() + this.config.sessionAbsoluteMs);
    const idle = new Date(Math.min(now.getTime() + this.config.sessionIdleMs, absolute.getTime()));
    const row = this.deps.store.createSession({
      tokenHash: hashToken(token), createdAt: now, lastSeenAt: now, idleExpiresAt: idle, absoluteExpiresAt: absolute,
      ip, userAgent: userAgent?.slice(0, 256) ?? null,
    });
    return { token, session: this.toSession(row, idle, username) };
  }

  private toSession(row: SessionRow, expiresAt: Date, username?: string): Session {
    return { id: row.id, username: username ?? this.deps.store.getOwner()?.username ?? '', expiresAt };
  }

  private getDummyHash(): Promise<string> {
    this.dummyHash ??= this.deps.hasher.hash(randomBytes(16).toString('hex'));
    return this.dummyHash;
  }
}

export function validateNewPassword(username: string, password: string, path = 'password'): void {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw GitVaultError.validation(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`, [{ path, message: `At least ${MIN_PASSWORD_LENGTH} characters.` }]);
  }
  if (password.length > 256) throw GitVaultError.validation('Password is too long.', [{ path, message: 'At most 256 characters.' }]);
  if (password.trim().toLowerCase() === username.trim().toLowerCase()) {
    throw GitVaultError.validation('Password must differ from the username.', [{ path, message: 'Must differ from the username.' }]);
  }
}
