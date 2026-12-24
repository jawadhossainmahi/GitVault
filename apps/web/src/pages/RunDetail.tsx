import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import type { BranchResult, StepsResponse } from '@gitvault/contracts';
import { RunStateBadge } from '../components/status';
import { Alert, Badge, Button, Card, Loading, PageHeader, Table, Td, cn } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import { dateTime, duration, shortSha, TRIGGER_TEXT, WARNING_TEXT } from '../lib/format';
import { useRun } from '../lib/queries';

const ACTION: Record<BranchResult['action'], { label: string; tone: 'green' | 'slate' | 'red' | 'blue' }> = {
  create: { label: 'Created', tone: 'green' },
  'fast-forward': { label: 'Updated', tone: 'green' },
  noop: { label: 'Up to date', tone: 'slate' },
  'needs-attention': { label: 'Needs attention', tone: 'red' },
  error: { label: 'Error', tone: 'red' },
};

type Step = StepsResponse['items'][number];

/** Live log: fetches only new steps (afterSeq) every 1.5 s until the run is complete. */
function StepLog({ runId }: { runId: number }) {
  const [steps, setSteps] = useState<Step[]>([]);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let stopped = false;
    let lastSeq = 0;
    let timer: ReturnType<typeof setTimeout>;
    setSteps([]);
    const tick = async () => {
      try {
        const r = await api.get<StepsResponse>(`/runs/${runId}/steps?afterSeq=${lastSeq}`);
        if (stopped) return;
        if (r.items.length) setSteps((s) => [...s, ...r.items]);
        lastSeq = r.lastSeq;
        if (!r.complete) timer = setTimeout(() => void tick(), 1500);
      } catch (e) {
        if (!stopped) { setError(errorMessage(e)); timer = setTimeout(() => void tick(), 5000); }
      }
    };
    void tick();
    return () => { stopped = true; clearTimeout(timer); };
  }, [runId]);
  useEffect(() => { box.current?.scrollTo({ top: box.current.scrollHeight }); }, [steps.length]);

  return (
    <div ref={box} className="max-h-96 overflow-y-auto rounded-md bg-slate-900 p-3 font-mono text-xs leading-relaxed text-slate-200">
      {error && <p className="text-red-400">{error}</p>}
      {steps.length === 0 && <p className="text-slate-500">No log entries yet.</p>}
      {steps.map((s) => (
        <div key={s.seq} className="flex gap-3">
          <span className="shrink-0 text-slate-500">{new Date(s.at).toLocaleTimeString()}</span>
          <span className={cn('whitespace-pre-wrap break-all', s.level === 'error' && 'text-red-400', s.level === 'warn' && 'text-amber-300')}>{s.message}</span>
        </div>
      ))}
    </div>
  );
}

export function RunDetailPage() {
  const id = Number(useParams().id);
  const q = useRun(id);
  const qc = useQueryClient();
  const cancel = useMutation({ mutationFn: () => api.post(`/runs/${id}/cancel`), onSuccess: () => void qc.invalidateQueries(), onError: (e) => alert(errorMessage(e)) });

  if (q.isPending) return <Loading />;
  if (q.isError) return <Alert kind="error" title="Could not load the run">{errorMessage(q.error)}</Alert>;
  const r = q.data;

  return (
    <>
      <PageHeader
        title={<span className="flex flex-wrap items-center gap-3">Run #{r.id} <RunStateBadge state={r.state} /></span>}
        subtitle={<><Link to={`/jobs/${r.jobId}`} className="text-brand-700 hover:underline">{r.jobName}</Link> · {TRIGGER_TEXT[r.trigger]} · attempt {r.attempt}</>}
        actions={r.state === 'queued' && <Button variant="secondary" loading={cancel.isPending} onClick={() => cancel.mutate()}>Cancel</Button>}
      />
      <div className="space-y-4">
        {r.error && <Alert kind="error" title={r.error.code}>{r.error.message}</Alert>}
        {r.suggestedAction && <Alert kind="info" title="What to do">{r.suggestedAction}</Alert>}
        {r.nextAttemptRunId && <Alert kind="info">A retry was scheduled: <Link to={`/runs/${r.nextAttemptRunId}`} className="font-medium underline">run #{r.nextAttemptRunId}</Link>.</Alert>}

        <div className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
          {[
            ['Queued', dateTime(r.queuedAt)], ['Started', dateTime(r.startedAt)], ['Finished', dateTime(r.finishedAt)], ['Duration', duration(r.durationMs)],
          ].map(([k, v]) => (
            <div key={k} className="rounded-lg border border-slate-200 bg-white px-3 py-2 dark:border-slate-800 dark:bg-slate-900">
              <div className="text-xs text-slate-500">{k}</div><div className="mt-0.5 font-medium">{v}</div>
            </div>
          ))}
        </div>

        <Card title="Branches">
          {r.branches.length === 0 ? <p className="text-sm text-slate-500">{r.state === 'queued' || r.state === 'running' ? 'Waiting for results…' : 'No branch results.'}</p> : (
            <Table head={['Branch', 'Result', 'Commits', 'Before → after', 'Verified']}>
              {r.branches.map((b) => (
                <tr key={b.sourceBranch}>
                  <Td>
                    <span className="font-mono">{b.sourceBranch}</span> <span className="text-slate-400">→</span> <span className="font-mono">{b.destinationBranch}</span>
                    {b.explanation && <p className="mt-1 max-w-xl text-xs text-slate-600 dark:text-slate-400">{b.explanation}</p>}
                    {b.error && <p className="mt-1 text-xs text-red-600">{b.error.message}</p>}
                    {b.warnings.map((w) => <p key={w} className="mt-1 text-xs text-amber-700 dark:text-amber-400">{WARNING_TEXT[w]}</p>)}
                  </Td>
                  <Td><Badge tone={ACTION[b.action].tone}>{ACTION[b.action].label}</Badge></Td>
                  <Td>{b.commitsAdded ?? '—'}</Td>
                  <Td className="whitespace-nowrap font-mono text-xs">{shortSha(b.oldDstTip)} → {shortSha(b.newDstTip ?? b.srcTip)}</Td>
                  <Td>{b.verified ? <Badge tone="green">Yes</Badge> : <Badge>No</Badge>}</Td>
                </tr>
              ))}
            </Table>
          )}
        </Card>

        <Card title="Log"><StepLog runId={r.id} key={r.state === 'queued' ? 'q' : 'r'} /></Card>
        {r.previousRunId && <p className="text-sm text-slate-500">Previous attempt: <Link to={`/runs/${r.previousRunId}`} className="underline">run #{r.previousRunId}</Link></p>}
      </div>
    </>
  );
}
