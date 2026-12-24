import { err, ok, type BranchName, type Result } from './types';

/**
 * Validates a branch name using Git's check-ref-format rules plus GitVault's
 * own safety rules (no leading "-", no "refs/" prefix).
 *
 * The leading "-" rule matters most: a branch named "--upload-pack=evil" could
 * otherwise be read by git as an option instead of a value.
 */
export function parseBranchName(input: string, path = ''): Result<BranchName> {
  const fail = (message: string) => err({ path, message });

  if (input.length === 0) return fail('Branch name cannot be empty.');
  if (Buffer.byteLength(input, 'utf8') > 255) return fail('Branch name is too long (max 255 bytes).');
  if (input.startsWith('-')) return fail('Branch names cannot start with "-".');
  if (input.startsWith('refs/')) return fail('Use the plain branch name, without "refs/".');
  if (input === '@') return fail('"@" is not a valid branch name.');
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(input)) {
    return fail('Branch names cannot contain spaces, control characters or any of: ~ ^ : ? * [ \\');
  }
  if (input.includes('..')) return fail('Branch names cannot contain "..".');
  if (input.includes('@{')) return fail('Branch names cannot contain "@{".');
  if (input.startsWith('/') || input.endsWith('/') || input.includes('//')) {
    return fail('Branch names cannot start or end with "/" or contain "//".');
  }
  if (input.endsWith('.')) return fail('Branch names cannot end with ".".');
  for (const component of input.split('/')) {
    if (component.startsWith('.')) return fail('No part of a branch name can start with ".".');
    if (component.endsWith('.lock')) return fail('No part of a branch name can end with ".lock".');
  }
  return ok(input as BranchName);
}

export function isValidBranchName(input: string): boolean {
  return parseBranchName(input).ok;
}
