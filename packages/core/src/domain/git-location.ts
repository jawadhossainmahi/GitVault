/**
 * Validation of the two "no token" locations: a git remote URL and a folder on this computer.
 * Pure functions, so the same rules run in validation, at run time and in tests.
 */
import { basename, isAbsolute, normalize, sep } from 'node:path';

export type GitUrlCheck =
  | { ok: true; url: string; name: string; transport: 'https' | 'ssh' | 'file' }
  | { ok: false; message: string };

const SCP_LIKE = /^([A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+):(?!\/\/)([^\s]+)$/; // git@github.com:me/backup.git

/**
 * Accepts https://…, ssh://…, scp-like "git@host:path" and file:///… (e.g. a backup on an external drive).
 * Refuses passwords/tokens inside the URL: they would be stored in plain text. Your git login is used instead.
 */
export function checkGitUrl(input: string): GitUrlCheck {
  const raw = input.trim();
  if (raw.length === 0) return { ok: false, message: 'Enter the git URL of the backup repository.' };
  if (raw.length > 500 || /\s/.test(raw)) return { ok: false, message: 'That is not a valid git URL.' };
  if (raw.startsWith('-')) return { ok: false, message: 'That is not a valid git URL.' };

  const scp = SCP_LIKE.exec(raw);
  if (scp && !raw.includes('://')) {
    return { ok: true, url: raw, name: repoName(scp[3]!), transport: 'ssh' };
  }
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, message: 'Use a URL like https://github.com/you/backup.git or git@github.com:you/backup.git.' };
  }
  const scheme = u.protocol.slice(0, -1);
  if (scheme !== 'https' && scheme !== 'ssh' && scheme !== 'file') {
    return { ok: false, message: `"${scheme}://" is not allowed. Use https://, ssh:// (or git@host:path), or file://.` };
  }
  if (u.password || (scheme === 'https' && u.username)) {
    return { ok: false, message: 'Remove the user name / password / token from the URL. GitVault uses your own git login, so nothing secret needs to be stored.' };
  }
  if (scheme === 'file' && (u.host !== '' || !u.pathname.startsWith('/'))) {
    return { ok: false, message: 'Use file:///absolute/path/to/backup.git' };
  }
  if (u.search || u.hash) return { ok: false, message: 'The URL must not contain "?" or "#".' };
  return { ok: true, url: raw, name: repoName(u.pathname), transport: scheme };
}

function repoName(path: string): string {
  const last = path.replace(/\/+$/, '').split(/[/:]/).pop() ?? 'repository';
  return last.replace(/\.git$/, '') || 'repository';
}

/** Compares two remote URLs loosely (scheme, user, ".git" and case ignored) to spot "backing up into itself". */
export function sameRemote(a: string, b: string): boolean {
  const norm = (s: string) => {
    let x = s.trim().toLowerCase().replace(/\/+$/, '').replace(/\.git$/, '');
    const scp = SCP_LIKE.exec(x);
    if (scp && !x.includes('://')) x = `${scp[2]}/${scp[3]}`;
    else x = x.replace(/^[a-z+]+:\/\/([^@/]*@)?/, '');
    return x.replace(/:(\d+)?\//, '/');
  };
  return norm(a) === norm(b);
}

export type LocalPathCheck = { ok: true; path: string; name: string } | { ok: false; message: string };

/** The folder must be absolute and inside one of the allowed roots (GITVAULT_LOCAL_ROOTS, default: home folder). */
export function checkLocalPath(input: string, allowedRoots: string[]): LocalPathCheck {
  const raw = input.trim();
  if (!raw) return { ok: false, message: 'Enter the folder of your local clone.' };
  if (!isAbsolute(raw)) return { ok: false, message: 'Use the full path, e.g. /home/you/projects/api.' };
  const path = normalize(raw).replace(/(.)\/+$/, '$1');
  const inside = allowedRoots.some((root) => {
    const r = normalize(root).replace(/(.)\/+$/, '$1');
    return path === r || path.startsWith(r.endsWith(sep) ? r : r + sep);
  });
  if (!inside) return { ok: false, message: `GitVault may only read folders inside: ${allowedRoots.join(', ')} (setting GITVAULT_LOCAL_ROOTS).` };
  return { ok: true, path, name: basename(path) || path };
}

/** "refs/remotes/origin/" ↔ { mode: 'remote', remote: 'origin' }; "refs/heads/" ↔ { mode: 'local' }. */
export function refPrefixFor(mode: 'remote' | 'local', remote = 'origin'): string {
  return mode === 'local' ? 'refs/heads/' : `refs/remotes/${remote}/`;
}
export function parseRefPrefix(prefix: string): { mode: 'remote' | 'local'; remote: string | null } {
  const m = /^refs\/remotes\/([^/]+)\/$/.exec(prefix);
  return m ? { mode: 'remote', remote: m[1]! } : { mode: 'local', remote: null };
}
export const REMOTE_NAME = /^[A-Za-z0-9._-]+$/;
