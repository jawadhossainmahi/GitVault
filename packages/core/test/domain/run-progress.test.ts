import { describe, expect, it } from 'vitest';
import { parseGitProgress, withoutProgressLines } from '../../src/domain/run-progress';

describe('git progress lines', () => {
  it('reads percentages, counts, size and speed', () => {
    expect(parseGitProgress('Receiving objects:  45% (450/1000), 1.20 MiB | 600.00 KiB/s')).toEqual({
      label: 'Downloading', percent: 45, done: 450, total: 1000, bytes: '1.20 MiB', rate: '600.00 KiB/s',
    });
    expect(parseGitProgress('remote: Counting objects:  12% (11/90)        ')).toMatchObject({ label: 'Counting', percent: 12, done: 11, total: 90 });
    expect(parseGitProgress('Resolving deltas: 100% (5/5), done.')).toMatchObject({ label: 'Unpacking', percent: 100 });
    expect(parseGitProgress('Writing objects:  40% (2/5), 1.21 KiB | 1.21 MiB/s')).toMatchObject({ label: 'Uploading', percent: 40, rate: '1.21 MiB/s' });
    expect(parseGitProgress('remote: Enumerating objects: 90, done.')).toMatchObject({ label: 'Counting', percent: null, done: 90 });
  });

  it('ignores everything else', () => {
    for (const l of ['fatal: repository not found', 'remote: Permission denied', ' ! [rejected] main -> main (fetch first)', 'hint: Updates were rejected', '']) {
      expect(parseGitProgress(l)).toBeNull();
    }
  });

  it('strips progress from stderr but keeps real messages', () => {
    const raw = 'remote: Counting objects:  50% (1/2)\rremote: Counting objects: 100% (2/2), done.\nfatal: unable to access repo\n';
    expect(withoutProgressLines(raw)).toBe('fatal: unable to access repo');
  });
});
