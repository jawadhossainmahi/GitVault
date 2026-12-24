import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import type { JobSummary } from '@gitvault/contracts';
import { api, errorMessage } from '../lib/api';
import { describeSchedule, relativeTime, WARNING_TEXT } from '../lib/format';
import { HealthBadge, RunStateBadge } from './status';
import { Badge, Button, Table, Td } from './ui';

export function useRunNow() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (jobId: number) => api.post<{ created: boolean }>(`/jobs/${jobId}/runs`),
    onSettled: () => { void qc.invalidateQueries(); },
    onError: (e) => alert(errorMessage(e)),
  });
}

export function JobTable({ jobs }: { jobs: JobSummary[] }) {
  const runNow = useRunNow();
  return (
    <Table head={['Job', 'Health', 'Last success', 'Last run', 'Next run', '']}>
      {jobs.map((j) => {
        const active = j.lastRun?.state === 'queued' || j.lastRun?.state === 'running';
        return (
          <tr key={j.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/50">
            <Td>
              <Link to={`/jobs/${j.id}`} className="font-medium text-brand-700 hover:underline dark:text-brand-100">{j.name}</Link>
              <div className="mt-0.5 font-mono text-xs text-slate-500">
                {j.source.fullName} → {j.destination.fullName}
              </div>
              <div className="mt-1 flex flex-wrap gap-1">
                <Badge>{j.branchCount} branch{j.branchCount === 1 ? '' : 'es'}</Badge>
                {j.destination.ownership === 'shared' && <Badge tone="blue">shared destination</Badge>}
                {j.warnings.map((w) => <Badge key={w} tone="amber">{WARNING_TEXT[w]?.split(':')[0] ?? w}</Badge>)}
              </div>
            </Td>
            <Td><HealthBadge health={j.health} /></Td>
            <Td className="whitespace-nowrap text-slate-600 dark:text-slate-400">{relativeTime(j.lastSuccessAt)}</Td>
            <Td>{j.lastRun ? <Link to={`/runs/${j.lastRun.id}`}><RunStateBadge state={j.lastRun.state} /></Link> : <span className="text-slate-400">—</span>}</Td>
            <Td className="whitespace-nowrap text-slate-600 dark:text-slate-400">
              {j.enabled ? relativeTime(j.nextRunAt) : 'Disabled'}
              <div className="text-xs text-slate-400">{describeSchedule(j.schedule)}</div>
            </Td>
            <Td className="text-right">
              {!j.archived && (
                <Button size="sm" variant="secondary" disabled={active} loading={runNow.isPending && runNow.variables === j.id} onClick={() => runNow.mutate(j.id)}>
                  {active ? 'Running' : 'Run now'}
                </Button>
              )}
            </Td>
          </tr>
        );
      })}
    </Table>
  );
}
