import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import type { JobDetail, LocalInspectResponse, RestoreResponse, Schedule } from '@gitvault/contracts';
import { emptyLocalSource, localBranches } from '../components/local-pickers';
import { useRunNow } from '../components/JobTable';
import { BranchPicker, CredentialSelect, ScheduleEditor, type MappingRow } from '../components/pickers';
import { RunTable } from '../components/RunTable';
import { HealthBadge } from '../components/status';
import { Alert, Badge, Button, Card, CodeBlock, Empty, Field, Input, Loading, Modal, PageHeader, Table, Td, Textarea } from '../components/ui';
import { api, ApiError, errorMessage } from '../lib/api';
import { dateTime, describeSchedule, relativeTime, shortSha, WARNING_TEXT } from '../lib/format';
import { keys, useJob, useRuns } from '../lib/queries';

const MAPPING_STATUS = { ok: { label: 'Backed up', tone: 'green' }, needs_attention: { label: 'Needs attention', tone: 'red' }, error: { label: 'Error', tone: 'red' }, never_run: { label: 'Not yet', tone: 'slate' } } as const;

function EditModal({ job, onClose }: { job: JobDetail; onClose: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(job.name);
  const [schedule, setSchedule] = useState<Schedule>(job.schedule);
  const [mappings, setMappings] = useState<MappingRow[]>(job.mappings.map((m) => ({ source: m.source, destination: m.destination })));
  const [srcCred, setSrcCred] = useState(job.sourceCredential?.id ?? null);
  const [dstCred, setDstCred] = useState(job.destinationCredential?.id ?? null);
  const ls = job.localSource;
  const [fetchFirst, setFetchFirst] = useState(ls?.fetchFirst ?? false);
  const [watchChanges, setWatchChanges] = useState(ls?.watchChanges ?? false);
  const folder = useQuery({
    queryKey: ['local-inspect', job.source.fullName],
    queryFn: () => api.post<LocalInspectResponse>('/local/inspect', { path: job.source.fullName }),
    enabled: !!ls,
  });
  const [authorizedBy, setAuthorizedBy] = useState(job.authorizedBy);
  const [note, setNote] = useState(job.authorizationNote ?? '');
  const [error, setError] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: () => api.patch<JobDetail>(`/jobs/${job.id}`, {
      expectedUpdatedAt: job.updatedAt, name: name.trim(), schedule, mappings,
      ...(srcCred !== null ? { sourceCredentialId: srcCred } : {}),
      ...(dstCred !== null ? { destinationCredentialId: dstCred } : {}),
      ...(ls ? { watchChanges, ...(ls.refMode === 'remote' ? { sourceFetchFirst: fetchFirst } : {}) } : {}),
      authorizedBy: authorizedBy.trim(), authorizationNote: note.trim() || null,
    }),
    onSuccess: () => { void qc.invalidateQueries(); onClose(); },
    onError: (e) => setError(e instanceof ApiError && e.fields.length ? e.fields.map((f) => `${f.path}: ${f.message}`).join(' · ') : errorMessage(e)),
  });
  return (
    <Modal open wide onClose={onClose} title="Edit job"
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={save.isPending} disabled={mappings.length === 0} onClick={() => { setError(null); save.mutate(); }}>Save changes</Button></>}>
      <div className="space-y-5">
        {error && <Alert kind="error">{error}</Alert>}
        <p className="text-sm text-slate-500">Source and destination repositories can't change. Create a new job for a different repository.</p>
        <Field label="Name" htmlFor="ename"><Input id="ename" value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <Field label="Schedule"><ScheduleEditor value={schedule} onChange={setSchedule} /></Field>
        {(srcCred !== null || dstCred !== null) && (
          <div className="grid gap-4 sm:grid-cols-2">
            {srcCred !== null && <Field label="Source token"><CredentialSelect value={srcCred} onChange={setSrcCred} /></Field>}
            {dstCred !== null && <Field label="Destination token"><CredentialSelect value={dstCred} onChange={setDstCred} /></Field>}
          </div>
        )}
        {ls && (
          <div className="space-y-2 text-sm">
            {ls.refMode === 'remote' && <label className="flex items-center gap-2"><input type="checkbox" checked={fetchFirst} onChange={(e) => setFetchFirst(e.target.checked)} /> Run <code>git fetch {ls.remote}</code> before each scheduled backup</label>}
            <label className="flex items-center gap-2"><input type="checkbox" checked={watchChanges} onChange={(e) => setWatchChanges(e.target.checked)} /> Back up automatically when a selected branch gets new commits</label>
          </div>
        )}
        <Field label="Branches">
          {ls ? (
            folder.isPending ? <Loading label="Reading the folder…" />
              : folder.isError ? <Alert kind="error">{errorMessage(folder.error)}</Alert>
              : <BranchPicker branches={localBranches({ ...emptyLocalSource, info: folder.data, refMode: ls.refMode, remote: ls.remote ?? 'origin' })} ownership={job.destination.ownership} value={mappings} onChange={setMappings} />
          ) : (
            <BranchPicker credentialId={srcCred ?? undefined} githubId={job.source.githubId ?? undefined} ownership={job.destination.ownership} value={mappings} onChange={setMappings} />
          )}
        </Field>
        <Field label="Authorized by" htmlFor="eauth"><Input id="eauth" value={authorizedBy} onChange={(e) => setAuthorizedBy(e.target.value)} /></Field>
        <Field label="Note" htmlFor="enote"><Textarea id="enote" rows={2} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
      </div>
    </Modal>
  );
}

function RestoreCard({ jobId }: { jobId: number }) {
  const q = useQuery({ queryKey: ['restore', jobId], queryFn: () => api.get<RestoreResponse>(`/jobs/${jobId}/restore`) });
  if (q.isPending) return <Loading />;
  if (q.isError) return <Alert kind="error">{errorMessage(q.error)}</Alert>;
  const r = q.data;
  return (
    <div className="space-y-4 text-sm">
      <p className="text-slate-600 dark:text-slate-400">The backup is a normal Git repository. Get your code back with plain Git:</p>
      {r.branches.map((b) => (
        <div key={b.destination} className="space-y-1">
          <p className="font-medium"><code>{b.destination}</code> <span className="font-normal text-slate-500">· {b.lastBackedUpSha ? `${shortSha(b.lastBackedUpSha)} backed up ${relativeTime(b.lastBackedUpAt)}` : 'not backed up yet'}</span></p>
          <CodeBlock code={b.commands.join('\n')} />
        </div>
      ))}
      {r.notes.map((n, i) => <Alert key={i} kind="info">{n}</Alert>)}
    </div>
  );
}

export function JobDetailPage() {
  const id = Number(useParams().id);
  const q = useJob(id);
  const runs = useRuns({ jobId: id, limit: 15 });
  const qc = useQueryClient();
  const navigate = useNavigate();
  const runNow = useRunNow();
  const [editing, setEditing] = useState(false);
  const [tab, setTab] = useState<'runs' | 'restore'>('runs');
  const [actionError, setActionError] = useState<string | null>(null);
  const toggle = useMutation({
    mutationFn: (enable: boolean) => api.post(`/jobs/${id}/${enable ? 'enable' : 'disable'}`),
    onSuccess: () => void qc.invalidateQueries(),
    onError: (e) => setActionError(errorMessage(e)),
  });
  const archive = useMutation({
    mutationFn: () => api.delete(`/jobs/${id}`),
    onSuccess: () => { void qc.invalidateQueries(); navigate('/jobs'); },
    onError: (e) => setActionError(errorMessage(e)),
  });

  const lastRunKey = `${q.data?.lastRun?.id}:${q.data?.lastRun?.state}`;
  useEffect(() => { void runs.refetch(); }, [lastRunKey]); // eslint-disable-line react-hooks/exhaustive-deps

  if (q.isPending) return <Loading />;
  if (q.isError) return <Alert kind="error" title="Could not load the job">{errorMessage(q.error)}</Alert>;
  const j = q.data;
  const active = j.lastRun?.state === 'queued' || j.lastRun?.state === 'running';

  return (
    <>
      <PageHeader
        title={<span className="flex flex-wrap items-center gap-3">{j.name} <HealthBadge health={j.health} />{j.archived && <Badge>Archived</Badge>}</span>}
        subtitle={<span className="font-mono">{j.source.fullName} → {j.destination.fullName}</span>}
        actions={!j.archived && (
          <>
            <Button loading={runNow.isPending} disabled={active} onClick={() => runNow.mutate(id)}>{active ? 'Running…' : 'Run now'}</Button>
            <Button variant="secondary" onClick={() => setEditing(true)}>Edit</Button>
            <Button variant="secondary" loading={toggle.isPending} onClick={() => { setActionError(null); toggle.mutate(!j.enabled); }}>{j.enabled ? 'Disable' : 'Enable'}</Button>
            <Button variant="ghost" className="text-red-600" loading={archive.isPending}
              onClick={() => confirm('Archive this job? Scheduled backups stop. The backup repository on GitHub is NOT touched.') && archive.mutate()}>Archive</Button>
          </>
        )}
      />
      <div className="space-y-4">
        {actionError && <Alert kind="error">{actionError}</Alert>}
        {j.warnings.map((w) => <Alert key={w} kind="warn">{WARNING_TEXT[w] ?? w}</Alert>)}
        {j.health === 'needs_attention' && (
          <Alert kind="error" title="This backup needs your attention">
            A branch could not be fast-forwarded (force-push, deleted branch, or the destination was changed). GitVault left the backup untouched.
            Open the latest run for details and what to do.
          </Alert>
        )}

        <div className="grid gap-4 lg:grid-cols-3">
          <Card title="Branches" className="lg:col-span-2">
            <Table head={['Source', 'Destination', 'Status', 'Last backed up']}>
              {j.mappings.map((m) => (
                <tr key={m.source}>
                  <Td className="font-mono">{m.source}</Td>
                  <Td className="font-mono">{m.destination}</Td>
                  <Td><Badge tone={MAPPING_STATUS[m.status].tone}>{MAPPING_STATUS[m.status].label}</Badge></Td>
                  <Td className="whitespace-nowrap">{m.lastBackedUpSha ? <><code>{shortSha(m.lastBackedUpSha)}</code> <span className="text-slate-500">{relativeTime(m.lastBackedUpAt)}</span></> : '—'}</Td>
                </tr>
              ))}
            </Table>
          </Card>
          <Card title="Details">
            <dl className="space-y-2 text-sm">
              {[
                ['Schedule', j.enabled ? describeSchedule(j.schedule) : 'Disabled'],
                ['Next run', j.enabled ? dateTime(j.nextRunAt) : '—'],
                ['Last success', dateTime(j.lastSuccessAt)],
                ['Destination', `${j.destination.ownership}${j.destination.visibility ? `, ${j.destination.visibility}` : ''}`],
                ['Source', j.sourceCredential ? `token "${j.sourceCredential.label}"` : 'folder on this computer, your git login'],
                ...(j.localSource ? [['Backs up', j.localSource.refMode === 'remote' ? `${j.localSource.remote}/* (the server's branches)${j.localSource.fetchFirst ? ', fetched first' : ''}` : 'local branches']] : []),
                ...(j.localSource ? [['On new commits', j.localSource.watchChanges ? 'backs up within a minute' : 'waits for the schedule']] : []),
                ['Destination login', j.destinationCredential ? `token "${j.destinationCredential.label}"` : 'your git login'],
                ['Authorized by', j.authorizedBy],
                ...(j.authorizationNote ? [['Note', j.authorizationNote]] : []),
                ['Created', dateTime(j.createdAt)],
              ].map(([k, v]) => (
                <div key={k} className="grid grid-cols-[8rem_1fr] gap-2"><dt className="text-slate-500">{k}</dt><dd className="break-words">{v}</dd></div>
              ))}
            </dl>
          </Card>
        </div>

        <Card
          title={
            <span className="flex gap-1">
              {(['runs', 'restore'] as const).map((t) => (
                <button key={t} type="button" onClick={() => setTab(t)} className={`rounded-md px-3 py-1 text-sm ${tab === t ? 'bg-slate-100 font-semibold dark:bg-slate-800' : 'font-normal text-slate-500'}`}>
                  {t === 'runs' ? 'Recent runs' : 'Restore'}
                </button>
              ))}
            </span>
          }
          actions={tab === 'runs' && <Link to={`/runs`} className="text-sm text-brand-700 hover:underline">All runs</Link>}
        >
          {tab === 'runs' ? (
            runs.isPending ? <Loading /> : runs.isError ? <Alert kind="error">{errorMessage(runs.error)}</Alert>
              : runs.data.items.length === 0 ? <Empty title="No runs yet" /> : <RunTable runs={runs.data.items} showJob={false} />
          ) : <RestoreCard jobId={id} />}
        </Card>
      </div>
      {editing && <EditModal job={j} onClose={() => setEditing(false)} />}
    </>
  );
}
