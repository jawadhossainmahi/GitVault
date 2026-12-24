import type { PushStatus } from '../../ports';

export interface PorcelainRef {
  status: PushStatus;
  flag: string;
  summary: string | null;
}

/**
 * Parses `git push --porcelain` output. Each ref line is:
 *   <flag> TAB <from>:<to> TAB <summary> [(<reason>)]
 * Flags: ' ' fast-forward, '*' new ref, '=' up to date, '!' rejected,
 *        '+' forced update, '-' deleted. GitVault never forces or deletes,
 *        so '+' and '-' are reported as errors if they ever appear.
 */
export function parsePushPorcelain(stdout: string): Map<string, PorcelainRef> {
  const refs = new Map<string, PorcelainRef>();
  for (const line of stdout.split('\n')) {
    const m = /^([ *=!+-])\t([^\t]*):([^\t]+)\t(.*)$/.exec(line);
    if (!m) continue;
    const [, flag, , to, summary] = m as unknown as [string, string, string, string, string];
    let status: PushStatus;
    switch (flag) {
      case ' ': status = 'fast-forwarded'; break;
      case '*': status = 'created'; break;
      case '=': status = 'up-to-date'; break;
      case '!': status = 'rejected'; break;
      default: status = 'error';
    }
    refs.set(to, { status, flag, summary: summary.trim() || null });
  }
  return refs;
}
