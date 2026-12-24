import { parseBranchName } from './branch-name';
import type { BranchMapping, BranchName, Ownership, ValidationIssue } from './types';

export const SHARED_PREFIX = 'gitvault/';

/** FR-JOB-3 / FR-JOB-4: owned destinations mirror the name; shared ones get the "gitvault/" prefix. */
export function defaultDestination(source: BranchName, ownership: Ownership): BranchName {
  return (ownership === 'owned' ? source : `${SHARED_PREFIX}${source}`) as BranchName;
}

export interface RawMapping {
  source: string;
  destination: string;
}

/** Validates a job's mappings. Returns every issue found, not just the first. */
export function validateMappings(mappings: RawMapping[], ownership: Ownership | null): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (mappings.length === 0) {
    issues.push({ path: 'mappings', message: 'Select at least one branch.' });
    return issues;
  }
  const seenSource = new Set<string>();
  const seenDestination = new Set<string>();

  mappings.forEach((m, i) => {
    const src = parseBranchName(m.source, `mappings.${i}.source`);
    if (!src.ok) issues.push(src.error);
    const dst = parseBranchName(m.destination, `mappings.${i}.destination`);
    if (!dst.ok) issues.push(dst.error);

    if (seenSource.has(m.source)) {
      issues.push({ path: `mappings.${i}.source`, message: `Branch "${m.source}" is selected twice.` });
    }
    if (seenDestination.has(m.destination)) {
      issues.push({ path: `mappings.${i}.destination`, message: `Destination branch "${m.destination}" is used twice.` });
    }
    seenSource.add(m.source);
    seenDestination.add(m.destination);

    if (ownership === 'shared') {
      if (!m.destination.startsWith(SHARED_PREFIX) || m.destination.length <= SHARED_PREFIX.length) {
        issues.push({
          path: `mappings.${i}.destination`,
          message: `This repository isn't yours, so destination branches must start with "${SHARED_PREFIX}".`,
        });
      }
    }
  });
  return issues;
}

export function toBranchMappings(mappings: RawMapping[]): BranchMapping[] {
  return mappings.map((m) => ({ source: m.source as BranchName, destination: m.destination as BranchName }));
}
