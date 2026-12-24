import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import type { JobDetail, Repository, Schedule, ValidateJobResponse } from '@gitvault/contracts';
import { BranchPicker, CredentialSelect, RepoPicker, ScheduleEditor, type MappingRow } from '../components/pickers';
import { emptyGitDestination, emptyLocalSource, GitDestinationPicker, localBranches, LocalSourcePicker, type GitDestinationState, type LocalSourceState } from '../components/local-pickers';
import { Alert, Badge, Button, Card, Field, Input, PageHeader, Textarea, cn } from '../components/ui';
import { api, ApiError, errorMessage } from '../lib/api';
import { dateTime, describeSchedule } from '../lib/format';

const STEPS = ['Source', 'Destination', 'Branches', 'Schedule & confirm'] as const;
const STEP_PATHS: string[][] = [['source', 'watchChanges'], ['destination', 'allowPublicDestination'], ['mappings'], ['schedule', 'name', 'authorizedBy']];

interface Side { credentialId: number | null; repo: Repository | null }

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => { const t = setTimeout(() => setV(value), ms); return () => clearTimeout(t); }, [value, ms]);
  return v;
}

export function JobWizardPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [step, setStep] = useState(0);
  const [source, setSource] = useState<Side>({ credentialId: null, repo: null });
  const [dest, setDest] = useState<Side>({ credentialId: null, repo: null });
  const [sourceKind, setSourceKind] = useState<'local' | 'github'>('local');
  const [local, setLocal] = useState<LocalSourceState>(emptyLocalSource);
  const [destKind, setDestKind] = useState<'git' | 'github'>('git');
  const [gitDest, setGitDest] = useState<GitDestinationState>(emptyGitDestination);
  const [mappings, setMappings] = useState<MappingRow[]>([]);
  const [schedule, setSchedule] = useState<Schedule>({ kind: 'interval', minutes: 360 });
  const [name, setName] = useState('');
  const [authorizedBy, setAuthorizedBy] = useState('');
  const [authorizationNote, setAuthorizationNote] = useState('');
  const [allowPublic, setAllowPublic] = useState(false);
  const [runImmediately, setRunImmediately] = useState(true);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Destination ownership decides the default branch names; re-derive when it changes.
  const ownership = destKind === 'git' ? gitDest.ownership : (dest.repo?.ownership ?? 'owned');
  const sourceName = sourceKind === 'local' ? (local.info ? local.info.path.split('/').filter(Boolean).pop() ?? local.info.path : null) : (source.repo?.fullName ?? null);
  const destName = destKind === 'git' ? (gitDest.checked?.name ?? null) : (dest.repo?.fullName ?? null);
  const localKey = `${local.info?.path ?? ''}|${local.refMode}|${local.remote}`;
  useEffect(() => { setMappings([]); }, [localKey, sourceKind]);
  useEffect(() => {
    setMappings((ms) => ms.map((m) => ({ ...m, destination: ownership === 'shared' ? (m.destination.startsWith('gitvault/') ? m.destination : `gitvault/${m.source}`) : m.destination.replace(/^gitvault\//, '') })));
  }, [ownership]);
  useEffect(() => { if (sourceName && !name) setName(`${sourceName} backup`); }, [sourceName]); // eslint-disable-line react-hooks/exhaustive-deps

  const draft = useMemo(() => ({
    name: name || undefined,
    source: sourceKind === 'local'
      ? (local.info ? { kind: 'local' as const, path: local.info.path, refMode: local.refMode, ...(local.refMode === 'remote' ? { remote: local.remote, fetchFirst: local.fetchFirst } : {}) } : undefined)
      : (source.credentialId && source.repo ? { credentialId: source.credentialId, githubId: source.repo.githubId } : undefined),
    destination: destKind === 'git'
      ? (gitDest.checked ? { kind: 'git' as const, url: gitDest.checked.url, ownership: gitDest.ownership } : undefined)
      : (dest.credentialId && dest.repo ? { credentialId: dest.credentialId, githubId: dest.repo.githubId } : undefined),
    watchChanges: sourceKind === 'local' ? local.watchChanges : false,
    mappings: mappings.length ? mappings : undefined,
    schedule,
    allowPublicDestination: allowPublic,
    authorizedBy: authorizedBy || undefined,
  }), [name, source, dest, sourceKind, local, destKind, gitDest, mappings, schedule, allowPublic, authorizedBy]);
  const debounced = useDebounced(draft, 400);

  // Server-side dry run: the same rules as save (loops, branch conflicts, permissions, schedule).
  const validation = useQuery({
    queryKey: ['validate', debounced],
    queryFn: () => api.post<ValidateJobResponse>('/jobs/validate', debounced),
    enabled: !!debounced.source,
    placeholderData: (prev) => prev,
  });
  const v = validation.data;
  const issuesFor = (s: number) => (v?.issues ?? []).filter((i) => STEP_PATHS[s]!.some((p) => i.path === p || i.path.startsWith(p + '.')));
  const mappingIssues: Record<number, string> = {};
  for (const i of v?.issues ?? []) {
    const m = /^mappings\.(\d+)/.exec(i.path);
    if (m) mappingIssues[Number(m[1])] = i.message;
  }

  const canNext = [
    !!draft.source && (sourceKind === 'github' || local.refMode === 'local' || (local.info?.remotes.length ?? 0) > 0),
    !!draft.destination && (destKind === 'git' || dest.repo?.visibility !== 'public' || allowPublic),
    mappings.length > 0,
    true,
  ][step]!;

  const save = async () => {
    setSaveError(null);
    setSaving(true);
    try {
      const job = await api.post<JobDetail>('/jobs', {
        name: name.trim(), source: draft.source, destination: draft.destination, watchChanges: draft.watchChanges, mappings, schedule,
        allowPublicDestination: allowPublic, authorizedBy: authorizedBy.trim(), authorizationNote: authorizationNote.trim() || null,
        enabled: true, runImmediately,
      });
      await qc.invalidateQueries();
      navigate(`/jobs/${job.id}`);
    } catch (e) {
      setSaveError(e instanceof ApiError && e.fields.length ? e.fields.map((f) => `${f.path}: ${f.message}`).join(' · ') : errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <PageHeader title="New backup job" subtitle="One-way, fast-forward-only copy of selected branches with full history." actions={<Link to="/jobs"><Button variant="ghost">Cancel</Button></Link>} />
      <ol className="mb-6 flex flex-wrap gap-2 text-sm">
        {STEPS.map((s, i) => (
          <li key={s}>
            <button type="button" disabled={i > step} onClick={() => setStep(i)}
              className={cn('rounded-full px-3 py-1', i === step ? 'bg-brand-700 text-white' : i < step ? 'bg-brand-100 text-brand-800 dark:bg-brand-800/40 dark:text-brand-100' : 'bg-slate-100 text-slate-500 dark:bg-slate-800')}>
              {i + 1}. {s}
            </button>
          </li>
        ))}
      </ol>

      <Card>
        {step === 0 && (
          <div className="space-y-5">
            <KindToggle value={sourceKind} onChange={setSourceKind} options={[['local', 'A folder on this computer'], ['github', 'GitHub, with a token']]} />
            {sourceKind === 'local' ? <LocalSourcePicker value={local} onChange={setLocal} /> : (
              <>
                <p className="text-sm text-slate-600 dark:text-slate-400">Which repository do you want to back up? Use a token that can <b>read</b> it.</p>
                <Field label="Token" htmlFor="src-cred"><CredentialSelect id="src-cred" value={source.credentialId} onChange={(id) => setSource({ credentialId: id, repo: null })} /></Field>
                {source.credentialId && <RepoPicker credentialId={source.credentialId} value={source.repo?.githubId ?? null} onChange={(r) => { setSource({ ...source, repo: r }); setMappings([]); }} />}
                {source.repo && <Alert kind="info">Selected <b className="font-mono">{source.repo.fullName}</b> ({source.repo.visibility}).</Alert>}
              </>
            )}
          </div>
        )}

        {step === 1 && (
          <div className="space-y-5">
            <KindToggle value={destKind} onChange={setDestKind} options={[['git', 'A git URL, with my git login'], ['github', 'GitHub, with a token']]} />
            {destKind === 'git' ? <GitDestinationPicker value={gitDest} onChange={setGitDest} /> : (<>
            <p className="text-sm text-slate-600 dark:text-slate-400">Where should the backup go? It must be an existing repository the token can <b>write</b> to. Create an empty private repository on GitHub first if needed.</p>
            <Field label="Token" htmlFor="dst-cred"><CredentialSelect id="dst-cred" value={dest.credentialId} onChange={(id) => setDest({ credentialId: id, repo: null })} /></Field>
            {dest.credentialId && <RepoPicker credentialId={dest.credentialId} needPush value={dest.repo?.githubId ?? null} onChange={(r) => setDest({ ...dest, repo: r })} />}
            {dest.repo && (
              <div className="space-y-3">
                <Alert kind="info">
                  Selected <b className="font-mono">{dest.repo.fullName}</b> · <Badge tone={dest.repo.ownership === 'owned' ? 'green' : 'blue'}>{dest.repo.ownership}</Badge>
                  {dest.repo.ownership === 'shared' && <> Backups will be written only to <code>gitvault/…</code> branches.</>}
                </Alert>
                {dest.repo.visibility === 'public' && (
                  <Alert kind="warn" title="This destination is PUBLIC">
                    Anyone on the internet could read the backed-up code. Never back up company or client code to a public repository.
                    <label className="mt-2 flex items-center gap-2"><input type="checkbox" checked={allowPublic} onChange={(e) => setAllowPublic(e.target.checked)} /> I understand and the source code may be public.</label>
                  </Alert>
                )}
              </div>
            )}
            </>)}
            {destKind === 'git' && gitDest.ownership === 'shared' && gitDest.checked && <Alert kind="info">Backups will be written only to <code>gitvault/…</code> branches.</Alert>}
          </div>
        )}

        {step === 2 && sourceKind === 'github' && source.credentialId && source.repo && (
          <BranchPicker credentialId={source.credentialId} githubId={source.repo.githubId} ownership={ownership} value={mappings} onChange={setMappings} issues={mappingIssues} />
        )}
        {step === 2 && sourceKind === 'local' && local.info && (
          <BranchPicker branches={localBranches(local)} ownership={ownership} value={mappings} onChange={setMappings} issues={mappingIssues} />
        )}

        {step === 3 && (
          <div className="space-y-5">
            <Field label="Job name" htmlFor="name"><Input id="name" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} /></Field>
            <Field label="Schedule">
              <ScheduleEditor value={schedule} onChange={setSchedule} />
              {v?.derived.nextRuns && <p className="text-xs text-slate-500">Next runs: {v.derived.nextRuns.map(dateTime).join(' · ')}</p>}
            </Field>
            <Field label="Who authorized this backup?" htmlFor="auth" hint='Required. e.g. "Me — my own repository" or "Team lead, email 2026-12-01".'>
              <Input id="auth" value={authorizedBy} onChange={(e) => setAuthorizedBy(e.target.value)} maxLength={200} />
            </Field>
            <Field label="Note (optional)" htmlFor="note"><Textarea id="note" rows={2} value={authorizationNote} onChange={(e) => setAuthorizationNote(e.target.value)} maxLength={2000} /></Field>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={runImmediately} onChange={(e) => setRunImmediately(e.target.checked)} /> Run the first backup right away</label>

            <div className="rounded-md bg-slate-50 p-4 text-sm dark:bg-slate-800/50">
              <p className="font-medium">Summary</p>
              <p className="mt-1 font-mono text-xs">{sourceKind === 'local' ? local.info?.path : sourceName} → {destKind === 'git' ? gitDest.checked?.url : destName}</p>
              <ul className="mt-2 space-y-0.5 font-mono text-xs">{mappings.map((m) => <li key={m.source}>{m.source} → {m.destination}</li>)}</ul>
              <p className="mt-2 text-xs">{describeSchedule(schedule)}. Fast-forward only: if the destination ever has commits the source doesn't, GitVault stops and asks you. It never overwrites or deletes.</p>
            </div>
          </div>
        )}

        {(issuesFor(step).length > 0 || (step === 3 && (v?.warnings.length ?? 0) > 0)) && (
          <div className="mt-5 space-y-2">
            {issuesFor(step).filter((i) => !/^mappings\.\d+/.test(i.path)).map((i, k) => <Alert key={k} kind="error">{i.message}</Alert>)}
            {step === 3 && v?.warnings.map((w, k) => <Alert key={`w${k}`} kind="warn">{w.message}</Alert>)}
          </div>
        )}
        {saveError && <div className="mt-5"><Alert kind="error" title="Could not create the job">{saveError}</Alert></div>}

        <div className="mt-6 flex justify-between border-t border-slate-200 pt-4 dark:border-slate-800">
          <Button variant="secondary" disabled={step === 0} onClick={() => setStep(step - 1)}>Back</Button>
          {step < 3 ? (
            <Button disabled={!canNext} onClick={() => setStep(step + 1)}>Next</Button>
          ) : (
            <Button loading={saving} disabled={!v?.valid || validation.isFetching} onClick={() => void save()}>Create job</Button>
          )}
        </div>
      </Card>
    </>
  );
}

function KindToggle<K extends string>({ value, onChange, options }: { value: K; onChange: (k: K) => void; options: [K, string][] }) {
  return (
    <div className="flex flex-wrap gap-2" role="radiogroup">
      {options.map(([k, label]) => (
        <Button key={k} size="sm" variant={value === k ? 'primary' : 'secondary'} role="radio" aria-checked={value === k} onClick={() => onChange(k)}>{label}</Button>
      ))}
    </div>
  );
}
