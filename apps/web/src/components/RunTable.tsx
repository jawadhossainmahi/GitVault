import { Link } from 'react-router';
import type { RunSummary } from '@gitvault/contracts';
import { dateTime, duration, relativeTime, TRIGGER_TEXT } from '../lib/format';
import { RunProgressBar } from './run-progress';
import { RunStateBadge } from './status';
import { DataTable, Td } from './ui';

function result(r: RunSummary): { text: string; error: boolean } {
  if (r.error) return { text: r.error.message, error: true };
  if (r.branchesTotal != null) {
    return { text: `${r.branchesChanged ?? 0} of ${r.branchesTotal} branch${r.branchesTotal === 1 ? '' : 'es'} updated · ${r.commitsAdded ?? 0} new commit${r.commitsAdded === 1 ? '' : 's'}`, error: false };
  }
  return { text: '—', error: false };
}

/** Backup runs. Fixed-layout table on desktop (long errors truncate, full text on hover); cards on small screens. */
export function RunTable({ runs, showJob = true }: { runs: RunSummary[]; showJob?: boolean }) {
  return (
    <>
      <div className="hidden md:block">
        <DataTable
          label="Backup runs"
          minWidth={showJob ? 900 : 720}
          columns={[
            { label: 'Run', width: '112px' },
            ...(showJob ? [{ label: 'Repository', width: '22%' }] : []),
            { label: 'Status', width: '176px' },
            { label: 'Started', width: '128px' },
            { label: 'Duration', width: '96px' },
            { label: 'Result', width: showJob ? '34%' : '44%' },
          ]}
        >
          {runs.map((r) => {
            const res = result(r);
            return (
              <tr key={r.id} className="transition-colors hover:bg-hover">
                <Td>
                  <Link to={`/runs/${r.ref}`} className="font-mono text-[13px] font-medium text-accent-text hover:underline">#{r.id}</Link>
                  <div className="truncate text-xs text-muted">{TRIGGER_TEXT[r.trigger]}{r.attempt > 1 ? ` · try ${r.attempt}` : ''}</div>
                </Td>
                {showJob && <Td><Link to={`/jobs/${r.jobRef}`} className="block truncate text-fg hover:underline" title={r.jobName}>{r.jobName}</Link></Td>}
                <Td><RunStateBadge state={r.state} /></Td>
                <Td><span className="block truncate text-fg" title={dateTime(r.startedAt ?? r.queuedAt)}>{relativeTime(r.startedAt ?? r.queuedAt)}</span></Td>
                <Td className="tabular-nums text-muted">{duration(r.durationMs)}</Td>
                <Td>{r.state === 'running' || r.state === 'queued'
                  ? <RunProgressBar progress={r.progress} state={r.state} startedAt={r.startedAt} />
                  : <span className={res.error ? 'block truncate text-danger-text' : 'block truncate text-muted'} title={res.text}>{res.text}</span>}</Td>
              </tr>
            );
          })}
        </DataTable>
      </div>
      <ul className="divide-y divide-line md:hidden" aria-label="Backup runs">
        {runs.map((r) => {
          const res = result(r);
          return (
            <li key={r.id} className="relative space-y-1.5 px-4 py-3.5 transition-colors active:bg-hover">
              <div className="flex items-center justify-between gap-3">
                <Link to={`/runs/${r.ref}`} className="min-w-0 truncate text-[15px] font-semibold text-fg after:absolute after:inset-0">
                  <span className="font-mono text-accent-text">#{r.id}</span>{showJob && <> · {r.jobName}</>}
                </Link>
                <RunStateBadge state={r.state} />
              </div>
              <p className="text-[13px] text-muted">{TRIGGER_TEXT[r.trigger]} · {relativeTime(r.startedAt ?? r.queuedAt)} · {duration(r.durationMs)}</p>
              {(r.state === 'running' || r.state === 'queued') && <RunProgressBar progress={r.progress} state={r.state} startedAt={r.startedAt} />}
              {res.text !== '—' && <p className={res.error ? 'line-clamp-2 text-[13px] text-danger-text' : 'text-[13px] text-muted'}>{res.text}</p>}
            </li>
          );
        })}
      </ul>
    </>
  );
}
