import { z } from 'zod';
import { IsoDate } from './common';

export const authStatus = z.object({ setupComplete: z.boolean(), authenticated: z.boolean(), username: z.string().nullable() });
export const setupRequest = z.object({
  username: z.string().trim().min(1, 'Required.').max(64),
  password: z.string().min(12, 'At least 12 characters.').max(256),
}).refine((v) => v.password.trim().toLowerCase() !== v.username.trim().toLowerCase(), { path: ['password'], message: 'Password must differ from username.' });
export const loginRequest = z.object({ username: z.string().min(1, 'Required.').max(64), password: z.string().min(1, 'Required.').max(256) });
export const changePasswordRequest = z.object({
  currentPassword: z.string().min(1, 'Required.').max(256),
  newPassword: z.string().min(12, 'At least 12 characters.').max(256),
});
export const userResponse = z.object({ username: z.string() });
export const health = z.object({
  status: z.literal('ok'),
  version: z.string(),
  worker: z.object({ lastBeatAt: IsoDate.nullable(), healthy: z.boolean() }),
});
export type AuthStatus = z.infer<typeof authStatus>;
export type SetupRequest = z.infer<typeof setupRequest>;
export type LoginRequest = z.infer<typeof loginRequest>;
export type ChangePasswordRequest = z.infer<typeof changePasswordRequest>;
