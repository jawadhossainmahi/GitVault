import { describe, expect, it } from 'vitest';
import { parseBranchName } from '../../src/domain/branch-name';

describe('parseBranchName', () => {
  it.each(['main', 'feature/login', 'release-1.2', 'gitvault/main', 'user/jawad/fix_bug', 'héllo', 'a'.repeat(255)])(
    'accepts %s', (name) => expect(parseBranchName(name).ok).toBe(true));

  it.each([
    ['', 'empty'],
    ['--upload-pack=evil', 'leading dash (argument injection)'],
    ['-f', 'leading dash'],
    ['refs/heads/main', 'refs/ prefix'],
    ['@', 'lone @'],
    ['has space', 'space'],
    ['a..b', 'double dot'],
    ['a@{b', '@{'],
    ['a~1', 'tilde'], ['a^', 'caret'], ['a:b', 'colon'], ['a?', 'question mark'], ['a*', 'asterisk'], ['a[b', 'bracket'], ['a\\b', 'backslash'],
    ['/main', 'leading slash'], ['main/', 'trailing slash'], ['a//b', 'double slash'],
    ['main.', 'trailing dot'], ['.hidden', 'component starting with dot'], ['a/.b', 'component starting with dot'],
    ['main.lock', '.lock suffix'], ['a.lock/b', 'component .lock'],
    ['tab\there', 'control char'], ['x\u007f', 'DEL'],
    ['a'.repeat(256), 'too long'],
  ])('rejects %j (%s)', (name) => expect(parseBranchName(name).ok).toBe(false));

  it('reports the given path', () => {
    const r = parseBranchName('-x', 'mappings.0.source');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.path).toBe('mappings.0.source');
  });
});
