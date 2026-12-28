import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import type { JobDetail, LocalInspectResponse, RestoreResponse, Schedule } from '@gitvault/contracts';
import { BarChart, bucketByDay, OUTCOME_SERIES } from '../components/charts';
import { AuthorizationField, describeAuthorization } from '../components/authorization';
import { DeleteJobModal } from '../components/DeleteJobModal';
import { Icon } from '../components/icons';
import { emptyLocalSource, localBranches } from '../components/local-pickers';
import { REPO_KIND, useRunNow } from '../components/JobTable';
import { Menu } from '../components/menu';
import { BranchPicker, CredentialSelect, ScheduleEditor, type MappingRow } from '../components/pickers';
import { RunProgressBar } from '../components/run-progress';
import { RunTable } from '../components/RunTable';
import { repoStatus, RepoStatusBadge } from '../components/status';
import { useToast } from '../components/toast';
import {
  Alert, Badge, Button, Card, Check, CodeBlock, ConfirmDialog, DetailRow, Empty, ErrorState, Field, Input, Loading, Modal, PageHeader, PathText,
  Metric, SkeletonRows, Table, Tabs, Td, Textarea, type Tone,
} from '../components/ui';
import { api, ApiError, errorMessage } from '../lib/api';
import { countdown, dateTime, describeSchedule, duration, relativeTime, shortSha, WARNING_TEXT } from '../lib/format';
import { keys, useJob, useJobStats, useRuns } from '../lib/queries';

/** Numbers and charts for one repository: totals over its history and the last 30 days. */
function JobStats({ job }: { job: JobDetail }) {
  const active = job.lastRun?.state === 'queued' || job.lastRun?.state === 'running';
  const q = useJobStats(job.id, active);
  // Refresh as soon as a run starts or finishes, not only on the slow poll.
  const { refetch } = q;
  useEffect(() => { void refetch(); }, [refetch, job.lastRun?.id, job.lastRun?.state]);
  const [chart, setChart] = useState<'runs' | 'commits'>('runs');
  if (q.isError) return <Card><ErrorState title="Could not load statistics" error={q.error} onRetry={() => void q.refetch()} /></Card>;
  const s = q.data;
  const days = s ? bucketByDay(s.recent, s.days) : [];
  const ok = s?.recent.filter((r) => r.state === 'succeeded' || r.state === 'succeeded_with_warnings').length ?? 0;
  const durations = s?.recent.map((r) => r.durationMs).filter((d): d is number => d != null) ?? [];
  const avg = durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null;
  const commits30 = days.reduce((n, b) => n + b.commits, 0);
  return (
    <>
      <Card flush className="overflow-hidden">
        {!s ? <div className="grid grid-cols-2 gap-4 p-5 lg:grid-cols-5">{Array.from({ length: 5 }, (_, i) => <div key={i} className="space-y-2"><div className="skeleton h-3 w-20 rounded" /><div className="skeleton h-5 w-14 rounded" /></div>)}</div> : (
          <div className="hairline-grid grid grid-cols-2 lg:grid-cols-5">
            <Metric icon="history" label="Backups run" value={s.totals.runs.toLocaleString()} sub={`${s.totals.succeeded} succeeded · ${s.totals.problems} problem${s.totals.problems === 1 ? "" : "s"}`} />
            <Metric icon="shieldCheck" label={`Success rate (${s.days} days)`} value={s.recent.length ? `${Math.round((ok / s.recent.length) * 100)}%` : '—'}
              tone={s.recent.length && ok < s.recent.length ? 'warning' : s.recent.length ? 'success' : undefined} sub={`${ok} of ${s.recent.length} runs`} />
            <Metric icon="commit" label="Commits backed up" value={s.totals.commitsAdded.toLocaleString()} sub={`${commits30.toLocaleString()} in the last ${s.days} days`} />
            <Metric icon="timer" label="Average duration" value={duration(avg)} sub={durations.length ? `over ${durations.length} runs` : 'No finished runs yet'} />
            <Metric icon="clock" label="Next backup" value={!job.enabled ? 'Paused' : countdown(job.nextRunAt)} sub={job.enabled && job.nextRunAt ? dateTime(job.nextRunAt) : 'Resume to schedule backups'} />
          </div>
        )}
      </Card>
      <Card title={chart === 'runs' ? 'Backups per day' : 'Commits backed up per day'} description={s ? `Last ${s.days} days` : undefined}
        actions={<div className="flex gap-1">
          <Button size="sm" variant={chart === 'runs' ? 'secondary' : 'ghost'} aria-pressed={chart === 'runs'} onClick={() => setChart('runs')}>Runs</Button>
          <Button size="sm" variant={chart === 'commits' ? 'secondary' : 'ghost'} aria-pressed={chart === 'commits'} onClick={() => setChart('commits')}>Commits</Button>
        </div>}>
        {!s ? <div className="skeleton h-44 rounded-xl" /> : chart === 'runs'
          ? <BarChart label="Backups per day by outcome" data={days} series={OUTCOME_SERIES} value={(b, k) => b[k as 'ok' | 'other' | 'bad']} unit={(n) => `${n} run${n === 1 ? '' : 's'}`} />
          : <BarChart label="Commits backed up per day" data={days} series={[{ key: 'commits', name: 'Commits backed up', color: 'var(--chart-commits)' }]} value={(b) => b.commits} unit={(n) => `${n.toLocaleString()} commit${n === 1 ? '' : 's'}`} />}
      </Card>
    </>
  );
}

const MAPPING_STATUS: Record<JobDetail['mappings'][number]['status'], { label: string; tone: Tone; icon: 'checkCircle' | 'alert' | 'xCircle' | 'circleDashed' }> = {
  ok: { label: 'Backed up', tone: 'success', icon: 'checkCircle' },
  needs_attention: { label: 'Needs attention', tone: 'danger', icon: 'alert' },
  error: { label: 'Error', tone: 'danger', icon: 'xCircle' },
  never_run: { label: 'Not yet', tone: 'neutral', icon: 'circleDashed' },
};

function EditModal({ job, onClose }: { job: JobDetail; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const ls = job.localSource;
  const initial = useMemo(() => ({
    name: job.name, schedule: job.schedule as Schedule,
    mappings: job.mappings.map((m) => ({ source: m.source, destination: m.destination })) as MappingRow[],
    srcCred: job.sourceCredential?.id ?? null, dstCred: job.destinationCredential?.id ?? null,
    fetchFirst: ls?.fetchFirst ?? false, watchChanges: ls?.watchChanges ?? false,
    authorizedBy: job.authorizedBy, note: job.authorizationNote ?? '',
  }), [job, ls]);
  const [v, setV] = useState(initial);
  const set = <K extends keyof typeof v>(k: K, value: (typeof v)[K]) => setV((s) => ({ ...s, [k]: value }));
  const dirty = JSON.stringify(v) !== JSON.stringify(initial);
  const folder = useQuery({
    queryKey: ['local-inspect', job.source.fullName],
    queryFn: () => api.post<LocalInspectResponse>('/local/inspect', { path: job.source.fullName }),
    enabled: !!ls,
  });
  const [error, setError] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: () => api.patch<JobDetail>(`/jobs/${job.id}`, {
      expectedUpdatedAt: job.updatedAt, name: v.name.trim(), schedule: v.schedule, mappings: v.mappings,
      ...(v.srcCred !== null ? { sourceCredentialId: v.srcCred } : {}),
      ...(v.dstCred !== null ? { destinationCredentialId: v.dstCred } : {}),
      ...(ls ? { watchChanges: v.watchChanges, ...(ls.refMode === 'remote' ? { sourceFetchFirst: v.fetchFirst } : {}) } : {}),
      authorizedBy: v.authorizedBy.trim(), authorizationNote: v.note.trim() || null,
    }),
    onSuccess: () => { void qc.invalidateQueries(); toast.success('Changes saved.'); onClose(); },
    onError: (e) => setError(e instanceof ApiError && e.fields.length ? e.fields.map((f) => `${f.path}: ${f.message}`).join(' · ') : errorMessage(e)),
  });
  const nameError = v.name.trim() ? undefined : 'Enter a name.';
  const authError = !v.authorizedBy.trim();
  const canSave = dirty && v.mappings.length > 0 && !nameError && !authError;

  return (
    <Modal open size="lg" onClose={onClose} title="Edit backup job" busy={save.isPending} dirty={dirty}
      description="Source and destination can't change. Create a new job for a different repository."
      footer={<>
        {dirty && <span className="mr-auto hidden text-[13px] text-muted sm:inline">Unsaved changes</span>}
        <Button variant="secondary" onClick={onClose} disabled={save.isPending}>Cancel</Button>
        <Button type="submit" form="edit-job-form" loading={save.isPending} disabled={!canSave}>Save changes</Button>
      </>}>
      <form id="edit-job-form" className="space-y-6" noValidate onSubmit={(e) => { e.preventDefault(); if (canSave && !save.isPending) { setError(null); save.mutate(); } }}>
        {error && <Alert kind="error" title="Could not save">{error}</Alert>}
        <Field label="Name" htmlFor="ename" error={nameError}><Input id="ename" value={v.name} maxLength={100} onChange={(e) => set('name', e.target.value)} /></Field>
        <Field label="Schedule"><ScheduleEditor value={v.schedule} onChange={(s) => set('schedule', s)} /></Field>
        {(v.srcCred !== null || v.dstCred !== null) && (
          <div className="grid gap-4 sm:grid-cols-2">
            {v.srcCred !== null && <Field label="Source token" htmlFor="esrc"><CredentialSelect id="esrc" value={v.srcCred} onChange={(id) => set('srcCred', id)} /></Field>}
            {v.dstCred !== null && <Field label="Destination token" htmlFor="edst"><CredentialSelect id="edst" value={v.dstCred} onChange={(id) => set('dstCred', id)} /></Field>}
          </div>
        )}
        {ls && (
          <div className="space-y-3">
            {ls.refMode === 'remote' && <Check checked={v.fetchFirst} onChange={(c) => set('fetchFirst', c)} label={<>Run <code className="text-[12.5px]">git fetch {ls.remote}</code> before each scheduled backup</>} />}
            <Check checked={v.watchChanges} onChange={(c) => set('watchChanges', c)} label="Back up automatically when a selected branch gets new commits" />
          </div>
        )}
        <Field label="Branches" error={v.mappings.length === 0 ? 'Select at least one branch.' : undefined}>
          {ls ? (
            folder.isPending ? <Loading label="Reading the folder…" />
              : folder.isError ? <Alert kind="error">{errorMessage(folder.error)}</Alert>
              : <BranchPicker branches={localBranches({ ...emptyLocalSource, info: folder.data, refMode: ls.refMode, remote: ls.remote ?? 'origin' })} ownership={job.destination.ownership} value={v.mappings} onChange={(m) => set('mappings', m)} />
          ) : (
            <BranchPicker credentialId={v.srcCred ?? undefined} githubId={job.source.githubId ?? undefined} ownership={job.destination.ownership} value={v.mappings} onChange={(m) => set('mappings', m)} />
          )}
        </Field>
        <AuthorizationField idPrefix="eauth" value={v.authorizedBy} onChange={(a) => set('authorizedBy', a)} />
        <Field label="Note" htmlFor="enote" optional><Textarea id="enote" rows={2} value={v.note} maxLength={2000} onChange={(e) => set('note', e.target.value)} /></Field>
      </form>
    </Modal>
  );
}

function RestorePanel({ jobId }: { jobId: number }) {
  const q = useQuery({ queryKey: ['restore', jobId], queryFn: () => api.get<RestoreResponse>(`/jobs/${jobId}/restore`) });
  if (q.isPending) return <Loading />;
  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  const r = q.data;
  return (
    <div className="space-y-5 text-sm">
      <p className="text-muted">The backup is a normal Git repository. Get your code back with plain Git:</p>
      {r.branches.map((b) => (
        <div key={b.destination} className="space-y-2">
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="inline-flex items-center gap-1.5 font-mono text-[13px] font-medium text-fg"><Icon name="branch" className="h-3.5 w-3.5 text-subtle" />{b.destination}</span>
            <span className="text-[13px] text-muted">{b.lastBackedUpSha ? <><span className="font-mono">{shortSha(b.lastBackedUpSha)}</span> backed up {relativeTime(b.lastBackedUpAt)}</> : 'not backed up yet'}</span>
          </p>
          <CodeBlock code={b.commands.join('\n')} />
        </div>
      ))}
      {r.notes.map((n, i) => <Alert key={i} kind="info">{n}</Alert>)}
    </div>
  );
}

export function JobDetailPage() {
  // The URL carries the encrypted ref (/jobs/<ref>); the numeric id comes with the data.
  const ref = useParams().id ?? '';
  const q = useJob(ref);
  const id = q.data?.id ?? 0;
  const runs = useRuns({ jobId: id, limit: 15 }, false, id > 0);
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const runNow = useRunNow();
  const [params, setParams] = useSearchParams();
  const editing = params.get('edit') === '1';
  const setEditing = (on: boolean) => setParams(on ? { edit: '1' } : {}, { replace: true });
  const [dialog, setDialog] = useState<'delete' | 'archive' | null>(null);
  const [tab, setTab] = useState<'runs' | 'restore'>('runs');
  const toggle = useMutation({
    mutationFn: (enable: boolean) => api.post(`/jobs/${id}/${enable ? 'enable' : 'disable'}`),
    onSuccess: (_d, enable) => { void qc.invalidateQueries(); toast.success(enable ? 'Scheduled backups resumed.' : 'Scheduled backups paused.'); },
    onError: (e) => toast.error(errorMessage(e)),
  });

  // An old numeric link (/jobs/1): show the encrypted ref in the address bar instead.
  const dataRef = q.data?.ref;
  useEffect(() => { if (dataRef && dataRef !== ref) navigate(`/jobs/${dataRef}${editing ? '?edit=1' : ''}`, { replace: true }); }, [dataRef, ref]); // eslint-disable-line react-hooks/exhaustive-deps

  const lastRunKey = `${q.data?.lastRun?.id}:${q.data?.lastRun?.state}`;
  useEffect(() => { void runs.refetch(); }, [lastRunKey]); // eslint-disable-line react-hooks/exhaustive-deps

  if (q.isPending) return <><div className="mb-6 space-y-2"><div className="skeleton h-3 w-24 rounded" /><div className="skeleton h-7 w-64 rounded" /></div><Card flush><SkeletonRows rows={4} /></Card></>;
  if (q.isError) {
    return (
      <>
        <PageHeader title="Repository" back={{ to: '/jobs', label: 'Repositories' }} />
        <Card><ErrorState title="Could not load this backup job" error={q.error} onRetry={() => void q.refetch()} retrying={q.isFetching} /></Card>
      </>
    );
  }
  const j = q.data;
  const active = j.lastRun?.state === 'queued' || j.lastRun?.state === 'running';
  const runBlocked = !j.enabled ? 'Paused: resume scheduled backups first' : active ? 'A backup is already in progress' : undefined;

  return (
    <>
      <PageHeader
        back={{ to: '/jobs', label: 'Repositories' }}
        title={<><span className="min-w-0 break-words">{j.name}</span><RepoStatusBadge status={repoStatus(j)} />{j.archived && <Badge icon="archive">Archived</Badge>}</>}
        meta={<>
          <Badge icon={REPO_KIND[j.source.kind].icon}>{REPO_KIND[j.source.kind].label}</Badge>
          <Badge icon="clock">{j.enabled ? describeSchedule(j.schedule) : 'Schedule paused'}</Badge>
          {j.enabled && j.nextRunAt && <span className="text-[13px] text-muted" title={dateTime(j.nextRunAt)}>Next backup {relativeTime(j.nextRunAt)}</span>}
        </>}
        actions={
          <>
            {!j.archived && (
              <>
                <Button loading={runNow.isPending} disabled={!!runBlocked} title={runBlocked} onClick={() => runNow.mutate(id)}>
                  {!runNow.isPending && <Icon name="play" className="h-3.5 w-3.5" />}{active ? 'Backing up…' : 'Run now'}
                </Button>
                <Button variant="secondary" onClick={() => setEditing(true)}><Icon name="edit" className="h-4 w-4" />Edit</Button>
              </>
            )}
            <Menu label="More actions" triggerClassName="h-9 w-9 touch:h-11 touch:w-11 rounded-lg border border-line-strong bg-surface text-muted shadow-sm backdrop-blur-md hover:bg-hover-strong hover:text-fg" trigger={<Icon name="more" className="h-4 w-4" />}
              items={[
                ...(!j.archived ? [
                  { label: j.enabled ? 'Pause scheduled backups' : 'Resume scheduled backups', icon: j.enabled ? 'pause' as const : 'play' as const, disabled: toggle.isPending, onSelect: () => toggle.mutate(!j.enabled) },
                  { label: 'Archive', icon: 'archive' as const, onSelect: () => setDialog('archive') },
                  'separator' as const,
                ] : []),
                { label: 'Delete job', icon: 'trash', danger: true, onSelect: () => setDialog('delete') },
              ]} />
          </>
        }
      />
      <div className="space-y-5">
        {j.warnings.map((w) => <Alert key={w} kind="warn">{WARNING_TEXT[w] ?? w}</Alert>)}
        {j.health === 'needs_attention' && (
          <Alert kind="error" title="This backup needs your attention"
            action={j.lastRun && <Link to={`/runs/${j.lastRun.ref}`} className="whitespace-nowrap text-[13px] font-medium text-fg underline underline-offset-2">Open latest run</Link>}>
            A branch could not be fast-forwarded (force-push, deleted branch, or the destination was changed). GitVault left the backup untouched.
            The latest run explains what happened and what to do.
          </Alert>
        )}

        {j.lastRun && (j.lastRun.state === 'running' || j.lastRun.state === 'queued') && (
          <Link to={`/runs/${j.lastRun.ref}`} className="glass animate-rise-in block rounded-card px-5 py-4 transition-shadow hover:shadow-md" aria-label="Open the running backup">
            <div className="mb-2 flex items-center justify-between gap-3">
              <span className="text-sm font-semibold text-fg">{j.lastRun.state === 'running' ? 'Backing up now' : 'Backup queued'}</span>
              <span className="inline-flex items-center gap-1 text-[13px] font-medium text-accent-text">Live details<Icon name="arrowRight" className="h-3.5 w-3.5" /></span>
            </div>
            <RunProgressBar progress={j.lastRun.progress} state={j.lastRun.state} startedAt={j.lastRun.startedAt} />
          </Link>
        )}

        <JobStats job={j} />

        <Card flush className="overflow-hidden">
          <div className="hairline-grid grid md:grid-cols-2">
            <div className="min-w-0 px-4 py-3.5 sm:px-5">
              <p className="mb-1 flex items-center gap-1.5 text-xs font-medium text-muted"><Icon name={REPO_KIND[j.source.kind].icon} className="h-3.5 w-3.5" />Source · {REPO_KIND[j.source.kind].label}</p>
              <PathText value={j.source.fullName} label="source" strong />
            </div>
            <div className="min-w-0 px-4 py-3.5 sm:px-5">
              <p className="mb-1 flex items-center gap-1.5 text-xs font-medium text-muted"><Icon name={REPO_KIND[j.destination.kind].icon} className="h-3.5 w-3.5" />Destination · {j.destination.ownership === 'shared' ? 'shared (gitvault/* branches only)' : 'yours'}{j.destination.visibility ? `, ${j.destination.visibility}` : ''}</p>
              <PathText value={j.destination.fullName} label="destination" strong />
            </div>
          </div>
        </Card>

        <div className="grid items-start gap-5 xl:grid-cols-3">
          <Card flush title="Branches" description={`${j.mappings.length} branch${j.mappings.length === 1 ? '' : 'es'}, fast-forward only`} className="xl:col-span-2">
            <ul className="divide-y divide-line md:hidden" aria-label="Branches">
              {j.mappings.map((m) => (
                <li key={m.source} className="space-y-1.5 px-4 py-3.5">
                  <div className="flex items-start justify-between gap-3">
                    <span className="min-w-0 break-all font-mono text-[13px] font-medium text-fg">{m.source}</span>
                    <Badge className="shrink-0" tone={MAPPING_STATUS[m.status].tone} icon={MAPPING_STATUS[m.status].icon}>{MAPPING_STATUS[m.status].label}</Badge>
                  </div>
                  {m.destination !== m.source && <p className="flex items-center gap-1.5 text-muted"><Icon name="arrowRight" className="h-3 w-3 shrink-0 text-subtle" /><span className="min-w-0 break-all font-mono text-[12.5px]">{m.destination}</span></p>}
                  <p className="text-[13px] text-muted">{m.lastBackedUpSha ? <><code className="text-[12.5px] text-fg">{shortSha(m.lastBackedUpSha)}</code> · {relativeTime(m.lastBackedUpAt)}</> : 'Not backed up yet'}</p>
                </li>
              ))}
            </ul>
            <Table className="hidden md:block" head={['Source', 'Destination', 'Status', 'Last backed up']}>
              {j.mappings.map((m) => (
                <tr key={m.source}>
                  <Td className="max-w-[16rem]"><span className="block truncate font-mono text-[12.5px] text-fg" title={m.source}>{m.source}</span></Td>
                  <Td className="max-w-[16rem]"><span className="block truncate font-mono text-[12.5px] text-muted" title={m.destination}>{m.destination}</span></Td>
                  <Td><Badge tone={MAPPING_STATUS[m.status].tone} icon={MAPPING_STATUS[m.status].icon}>{MAPPING_STATUS[m.status].label}</Badge></Td>
                  <Td className="whitespace-nowrap">{m.lastBackedUpSha ? <><code className="text-[12.5px] text-fg" title={m.lastBackedUpSha}>{shortSha(m.lastBackedUpSha)}</code> <span className="text-muted" title={dateTime(m.lastBackedUpAt)}>{relativeTime(m.lastBackedUpAt)}</span></> : <span className="text-muted">—</span>}</Td>
                </tr>
              ))}
            </Table>
          </Card>
          <Card title="Details">
            <dl className="-my-2 divide-y divide-line">
              <DetailRow label="Last success"><span title={dateTime(j.lastSuccessAt)}>{j.lastSuccessAt ? relativeTime(j.lastSuccessAt) : 'Never'}</span></DetailRow>
              <DetailRow label="Next backup">{j.enabled ? dateTime(j.nextRunAt) : 'Paused'}</DetailRow>
              <DetailRow label="Source access">{j.sourceCredential ? <>Token “{j.sourceCredential.label}”</> : 'Your git login'}</DetailRow>
              {j.localSource && <DetailRow label="Backs up">{j.localSource.refMode === 'remote' ? <><code className="text-[12.5px]">{j.localSource.remote}/*</code> (server branches){j.localSource.fetchFirst ? ', fetched first' : ''}</> : 'Local branches'}</DetailRow>}
              {j.localSource && <DetailRow label="New commits">{j.localSource.watchChanges ? 'Backed up within a minute' : 'Wait for the schedule'}</DetailRow>}
              <DetailRow label="Destination access">{j.destinationCredential ? <>Token “{j.destinationCredential.label}”</> : 'Your git login'}</DetailRow>
              <DetailRow label="Whose code" stacked>{describeAuthorization(j.authorizedBy)}</DetailRow>
              {j.authorizationNote && <DetailRow label="Note" stacked>{j.authorizationNote}</DetailRow>}
              <DetailRow label="Created">{dateTime(j.createdAt)}</DetailRow>
            </dl>
          </Card>
        </div>

        <Card flush
          title={<Tabs idBase="job" label="Job history" value={tab} onChange={setTab} tabs={[{ value: 'runs', label: 'Recent runs' }, { value: 'restore', label: 'Restore' }]} />}
          actions={tab === 'runs' && <Link to="/runs" className="tap inline-flex items-center gap-1 text-[13px] font-medium text-accent-text hover:underline">All history<Icon name="arrowRight" className="h-3.5 w-3.5" /></Link>}>
          <div id="job-panel" role="tabpanel" aria-labelledby={`job-tab-${tab}`} className={tab === 'restore' ? 'p-4 sm:p-5' : ''}>
            {tab === 'runs' ? (
              runs.isPending ? <SkeletonRows rows={3} /> : runs.isError ? <ErrorState error={runs.error} onRetry={() => void runs.refetch()} />
                : runs.data.items.length === 0 ? <Empty title="No runs yet" icon="history" compact>Press Run now to make the first backup.</Empty> : <RunTable runs={runs.data.items} showJob={false} />
            ) : <RestorePanel jobId={id} />}
          </div>
        </Card>
      </div>
      {editing && !j.archived && <EditModal job={j} onClose={() => setEditing(false)} />}
      {dialog === 'delete' && <DeleteJobModal job={j} onClose={() => setDialog(null)} onDeleted={() => navigate('/jobs', { replace: true })} />}
      <ConfirmDialog open={dialog === 'archive'} onClose={() => setDialog(null)} title="Archive this job?" confirmLabel="Archive" tone="primary" icon="archive"
        onConfirm={async () => { await api.post(`/jobs/${id}/archive`); await qc.invalidateQueries(); toast.success(<><b>{j.name}</b> archived. Find it with “Show archived”.</>); navigate('/jobs'); }}>
        <p>Scheduled backups stop and the job is hidden from the list. Its history is kept.</p>
        <p className="text-muted">The backup repository is not changed.</p>
      </ConfirmDialog>
    </>
  );
}
