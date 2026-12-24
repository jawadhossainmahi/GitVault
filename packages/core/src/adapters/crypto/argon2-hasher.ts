import { hash, verify } from '@node-rs/argon2';
import type { PasswordHasher } from '../../ports';

/** Argon2id, 64 MiB memory, 3 iterations, parallelism 1 (OWASP recommended range). */
const OPTIONS = { memoryCost: 65536, timeCost: 3, parallelism: 1, algorithm: 2 /* Argon2id */ } as const;

export class Argon2Hasher implements PasswordHasher {
  hash(password: string): Promise<string> {
    return hash(password, OPTIONS);
  }
  async verify(encoded: string, password: string): Promise<boolean> {
    try {
      return await verify(encoded, password);
    } catch {
      return false;
    }
  }
}

/** Fast hasher for tests only. */
export class InsecureTestHasher implements PasswordHasher {
  async hash(password: string) { return `test$${password}`; }
  async verify(h: string, password: string) { return h === `test$${password}`; }
}
