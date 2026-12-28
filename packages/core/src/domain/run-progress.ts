/**
 * Live progress of a running backup: which phase it is in, which branch, and what git is
 * transferring right now. The worker stores it on the run (throttled); the web app shows it.
 * It is a display aid only: nothing decides anything based on it.
 */
export const RUN_PHASES = ['preparing', 'reading', 'fetching', 'pushing', 'verifying', 'inspecting'] as const;
export type RunPhase = (typeof RUN_PHASES)[number];

/** One line of git's own progress output, e.g. "Receiving objects:  45% (450/1000), 1.20 MiB | 600.00 KiB/s". */
export interface GitTransfer {
  /** What git is doing, in plain words: Downloading, Unpacking, Uploading, Compressing, Counting. */
  label: string;
  percent: number | null;
  done: number | null;
  total: number | null;
  /** Amount transferred so far, as git prints it ("1.20 MiB"). */
  bytes: string | null;
  /** Speed, as git prints it ("600.00 KiB/s"). */
  rate: string | null;
}

export interface RunProgress {
  phase: RunPhase;
  /** Destination branch being backed up (pushing), else null. */
  branch: string | null;
  /** 1-based position of `branch` among the branches of this run. */
  branchIndex: number | null;
  branchTotal: number | null;
  transfer: GitTransfer | null;
}

export type ProgressSink = (progress: RunProgress) => void;

const LABELS: Record<string, string> = {
  'receiving objects': 'Downloading',
  'resolving deltas': 'Unpacking',
  'writing objects': 'Uploading',
  'compressing objects': 'Compressing',
  'counting objects': 'Counting',
  'enumerating objects': 'Counting',
};

const PROGRESS_LINE = /^(?:remote:\s*)?(Receiving objects|Resolving deltas|Writing objects|Compressing objects|Counting objects|Enumerating objects):\s+(?:(\d{1,3})%\s+\((\d+)\/(\d+)\)|(\d+))(?:,\s*([\d.]+\s*[KMGT]?i?B))?(?:\s*\|\s*([\d.]+\s*[KMGT]?i?B\/s))?/i;

/** Parses one progress line of `git fetch/push --progress`; null for anything else (errors, hints). */
export function parseGitProgress(line: string): GitTransfer | null {
  const m = PROGRESS_LINE.exec(line.trim());
  if (!m) return null;
  const percent = m[2] !== undefined ? Math.min(100, Number(m[2])) : null;
  return {
    label: LABELS[m[1]!.toLowerCase()] ?? m[1]!,
    percent,
    done: m[3] !== undefined ? Number(m[3]) : m[5] !== undefined ? Number(m[5]) : null,
    total: m[4] !== undefined ? Number(m[4]) : null,
    bytes: m[6]?.replace(/\s+/, ' ') ?? null,
    rate: m[7]?.replace(/\s+/, ' ') ?? null,
  };
}

/** Keeps git's stderr readable for error messages and classification: progress lines removed. */
export function withoutProgressLines(stderr: string): string {
  return stderr.split(/\r\n|\r|\n/).filter((l) => l.trim() && !parseGitProgress(l)).join('\n');
}
