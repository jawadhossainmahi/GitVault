import { z } from 'zod';
import { Id, IsoDate, Ownership, TokenType, Visibility, Sha } from './common';

export const credential = z.object({
  id: Id,
  label: z.string(),
  githubLogin: z.string(),
  tokenType: TokenType,
  tokenLast4: z.string().length(4),
  scopes: z.array(z.string()).nullable(),
  expiresAt: IsoDate.nullable(),
  expiringSoon: z.boolean(),
  expired: z.boolean(),
  lastValidatedAt: IsoDate,
  usedByJobs: z.number().int(),
  createdAt: IsoDate,
  updatedAt: IsoDate,
});
export type Credential = z.infer<typeof credential>;

const token = z.string().trim().min(20, 'Paste the full token.').max(512).regex(/^\S+$/, 'Token must not contain spaces.');
export const createCredentialRequest = z.object({ label: z.string().trim().min(1, 'Required.').max(100), token });
export const updateCredentialRequest = z.object({ label: z.string().trim().min(1, 'Required.').max(100), expectedUpdatedAt: IsoDate });
export const rotateCredentialRequest = z.object({ token, confirmIdentityChange: z.boolean().default(false) });
export const rotateCredentialResponse = z.object({
  credential,
  disabledJobs: z.array(z.object({ id: Id, name: z.string(), reason: z.string() })),
});
export type CreateCredentialRequest = z.infer<typeof createCredentialRequest>;

export const repository = z.object({
  githubId: z.number().int(),
  owner: z.string(),
  name: z.string(),
  fullName: z.string(),
  ownerType: z.enum(['User', 'Organization']),
  visibility: Visibility,
  defaultBranch: z.string().nullable(),
  archived: z.boolean(),
  permissions: z.object({ pull: z.boolean(), push: z.boolean(), admin: z.boolean() }),
  ownership: Ownership,
});
export type Repository = z.infer<typeof repository>;
export const repositoryList = z.object({ items: z.array(repository), cachedAt: IsoDate });
export const branch = z.object({ name: z.string(), sha: Sha, isDefault: z.boolean(), selectable: z.boolean(), reason: z.string().nullable() });
export type Branch = z.infer<typeof branch>;
export const branchList = z.object({ items: z.array(branch), cachedAt: IsoDate });
export const discoveryQuery = z.object({ refresh: z.enum(['true', 'false']).default('false').transform((v) => v === 'true') });
export const resolveRequest = z.object({ credentialId: Id, url: z.string().trim().min(1, 'Required.').max(500) });
