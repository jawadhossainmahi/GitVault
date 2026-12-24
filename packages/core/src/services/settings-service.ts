import type { SystemStore } from '../adapters/db/stores/system-store';
import { GitVaultError } from '../errors/gitvault-error';
import type { Clock } from '../ports';
import { assertFresh } from './credential-service';

export interface OwnerSettings {
  runRetentionDays: number;
  stepRetentionDays: number;
  credentialExpiryWarningDays: number;
}

const KEY = 'owner_settings';
const LIMITS: Record<keyof OwnerSettings, [number, number]> = {
  runRetentionDays: [30, 3650],
  stepRetentionDays: [7, 365],
  credentialExpiryWarningDays: [1, 90],
};

/** Owner-editable preferences, stored in the settings table (env vars hold infrastructure config). */
export class SettingsService {
  constructor(private readonly deps: { system: SystemStore; clock: Clock }, private readonly defaults: OwnerSettings) {}

  get(): OwnerSettings & { updatedAt: Date } {
    const stored = this.deps.system.getSetting<Partial<OwnerSettings>>(KEY);
    return { ...this.defaults, ...(stored?.value ?? {}), updatedAt: stored?.updatedAt ?? new Date(0) };
  }

  update(patch: Partial<OwnerSettings>, expectedUpdatedAt: Date, ip: string | null): OwnerSettings & { updatedAt: Date } {
    const current = this.get();
    assertFresh(current.updatedAt, expectedUpdatedAt);
    const fields: { path: string; message: string }[] = [];
    for (const [k, v] of Object.entries(patch) as [keyof OwnerSettings, number][]) {
      const [min, max] = LIMITS[k];
      if (!Number.isInteger(v) || v < min || v > max) fields.push({ path: k, message: `Must be between ${min} and ${max}.` });
    }
    if (fields.length > 0) throw GitVaultError.validation('Some settings are invalid.', fields);
    const { updatedAt: _u, ...values } = current;
    const now = this.deps.clock.now();
    this.deps.system.setSetting(KEY, { ...values, ...patch }, now);
    this.deps.system.audit({ at: now, action: 'settings.update', ip, details: patch });
    return this.get();
  }
}
