import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import type { JobDetail, Repository, Schedule, ValidateJobResponse } from '@gitvault/contracts';
import { BranchPicker, CredentialSelect, RepoPicker, ScheduleEditor, type MappingRow } from '../components/pickers';
import { emptyGitDestination, emptyLocalSource, GitDestinationPicker, localBranches, LocalSourcePicker, type GitDestinationState, type LocalSourceState } from '../components/local-pickers';
import { AuthorizationField, OWN_CODE } from '../components/authorization';
import { Icon, type IconName } from '../components/icons';
import { Alert, Badge, Button, Card, Check, Field, Input, LinkButton, PageHeader, Textarea, cn } from '../components/ui';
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
  // A new step starts at its top, not wherever the previous (longer) one was scrolled to.
  const goTo = (s: number) => { setStep(s); window.scrollTo(0, 0); };
  const [source, setSource] = useState<Side>({ credentialId: null, repo: null });
  const [dest, setDest] = useState<Side>({ credentialId: null, repo: null });
  const [sourceKind, setSourceKind] = useState<'local' | 'github'>('local');
  const [local, setLocal] = useState<LocalSourceState>(emptyLocalSource);
  const [destKind, setDestKind] = useState<'git' | 'github'>('git');
  const [gitDest, setGitDest] = useState<GitDestinationState>(emptyGitDestination);
  const [mappings, setMappings] = useState<MappingRow[]>([]);
  const [schedule, setSchedule] = useState<Schedule>({ kind: 'interval', minutes: 360 });
  const [name, setName] = useState('');
  const [authorizedBy, setAuthorizedBy] = useState(OWN_CODE);
  const [authorizationNote, setAuthorizationNote] = useState('');
  const [allowPublic, setAllowPublic] = useState(false);
  const [runImmediately, setRunImmediately] = useState(true);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const started = !!(local.info || source.repo || gitDest.checked || dest.repo);
  // Warn before a reload or tab close throws away a half-filled wizard.
  useEffect(() => {
    if (!started || saving) return;
    const onUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, [started, saving]);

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
      navigate(`/jobs/${job.ref}`);
    } catch (e) {
      setSaveError(e instanceof ApiError && e.fields.length ? e.fields.map((f) => `${f.path}: ${f.message}`).join(' · ') : errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="max-w-[56rem]">
      <PageHeader
        back={{ to: '/jobs', label: 'Repositories' }}
        title="New backup"
        description="A one-way, fast-forward-only copy of selected branches, with full history."
        actions={<span className="max-md:hidden"><LinkButton to="/jobs" variant="ghost">Cancel</LinkButton></span>}
      />
      <nav aria-label="Progress" className="mb-5 max-md:mb-4">
        {/* Phones: one line and a progress bar instead of four wrapping steps. */}
        <div className="md:hidden">
          <p className="flex items-baseline justify-between gap-3 text-sm"><span className="font-semibold text-fg">{STEPS[step]}</span><span className="text-[13px] tabular-nums text-muted">Step {step + 1} of {STEPS.length}</span></p>
          <div className="mt-2 flex gap-1.5" aria-hidden>{STEPS.map((s, i) => <span key={s} className={cn('h-1.5 flex-1 rounded-full transition-colors duration-300', i <= step ? 'bg-accent' : 'bg-line-strong')} />)}</div>
        </div>
        <ol className="hidden md:flex flex-wrap items-center gap-x-2 gap-y-2">
          {STEPS.map((s, i) => {
            const done = i < step;
            return (
              <li key={s} className="flex items-center gap-2">
                <button type="button" disabled={i > step} onClick={() => goTo(i)} aria-current={i === step ? 'step' : undefined}
                  className={cn('flex h-8 cursor-pointer items-center gap-2 rounded-lg pl-1.5 pr-2.5 text-[13px] transition-colors disabled:cursor-default',
                    i === step ? 'glass font-semibold text-fg' : done ? 'text-fg hover:bg-hover-strong' : 'text-muted')}>
                  <span className={cn('flex h-5 w-5 items-center justify-center rounded-full text-[11px] font-semibold tabular-nums',
                    done ? 'bg-accent text-accent-fg' : i === step ? 'bg-accent-soft text-accent-text ring-1 ring-accent' : 'bg-sunken text-muted')}>
                    {done ? <Icon name="check" className="h-3 w-3" /> : i + 1}
                  </span>
                  {s}
                </button>
                {i < STEPS.length - 1 && <Icon name="chevronRight" className="h-3.5 w-3.5 text-subtle" />}
              </li>
            );
          })}
        </ol>
      </nav>

      <Card>
        {step === 0 && (
          <div className="space-y-5">
            <KindToggle label="Source type" value={sourceKind} onChange={setSourceKind} options={[['local', 'A folder on this computer', 'folder'], ['github', 'GitHub, with a token', 'github']]} />
            {sourceKind === 'local' ? <LocalSourcePicker value={local} onChange={setLocal} /> : (
              <>
                <p className="text-sm text-muted">Which repository do you want to back up? Use a token that can <b>read</b> it.</p>
                <Field label="Token" htmlFor="src-cred"><CredentialSelect id="src-cred" value={source.credentialId} onChange={(id) => setSource({ credentialId: id, repo: null })} /></Field>
                {source.credentialId && <RepoPicker credentialId={source.credentialId} value={source.repo?.githubId ?? null} onChange={(r) => { setSource({ ...source, repo: r }); setMappings([]); }} />}
                {source.repo && <Alert kind="info">Selected <b className="font-mono">{source.repo.fullName}</b> ({source.repo.visibility}).</Alert>}
              </>
            )}
          </div>
        )}

        {step === 1 && (
          <div className="space-y-5">
            <KindToggle label="Destination type" value={destKind} onChange={setDestKind} options={[['git', 'A git URL, with my git login', 'link'], ['github', 'GitHub, with a token', 'github']]} />
            {destKind === 'git' ? <GitDestinationPicker value={gitDest} onChange={setGitDest} /> : (<>
            <p className="text-sm text-muted">Where should the backup go? It must be an existing repository the token can <b>write</b> to. Create an empty private repository on GitHub first if needed.</p>
            <Field label="Token" htmlFor="dst-cred"><CredentialSelect id="dst-cred" value={dest.credentialId} onChange={(id) => setDest({ credentialId: id, repo: null })} /></Field>
            {dest.credentialId && <RepoPicker credentialId={dest.credentialId} needPush value={dest.repo?.githubId ?? null} onChange={(r) => setDest({ ...dest, repo: r })} />}
            {dest.repo && (
              <div className="space-y-3">
                <Alert kind="info">
                  Selected <b className="font-mono">{dest.repo.fullName}</b> · <Badge tone={dest.repo.ownership === 'owned' ? 'success' : 'info'}>{dest.repo.ownership}</Badge>
                  {dest.repo.ownership === 'shared' && <> Backups will be written only to <code>gitvault/…</code> branches.</>}
                </Alert>
                {dest.repo.visibility === 'public' && (
                  <Alert kind="warn" title="This destination is PUBLIC">
                    Anyone on the internet could read the backed-up code. Never back up company or client code to a public repository.
                    <div className="mt-2"><Check checked={allowPublic} onChange={setAllowPublic} label="I understand, and this source code may be public." /></div>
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
          <div className="lg:grid lg:grid-cols-[minmax(0,1fr)_272px] lg:items-start lg:gap-6">
            <div className="space-y-5">
              <Field label="Job name" htmlFor="name"><Input id="name" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} /></Field>
              <Field label="Schedule">
                <ScheduleEditor value={schedule} onChange={setSchedule} />
                {v?.derived.nextRuns && <p className="text-xs leading-relaxed text-muted">Next runs: {v.derived.nextRuns.map(dateTime).join(' · ')}</p>}
              </Field>
              <AuthorizationField idPrefix="auth" value={authorizedBy} onChange={setAuthorizedBy} />
              <Field label="Note" htmlFor="note" optional><Textarea id="note" rows={2} value={authorizationNote} onChange={(e) => setAuthorizationNote(e.target.value)} maxLength={2000} /></Field>
              <Check checked={runImmediately} onChange={setRunImmediately} label="Run the first backup right away" />
            </div>

            {/* Beside the form on wide screens, so the whole job is visible while the last details are filled in. */}
            <aside aria-label="Summary" className="mt-6 rounded-xl border border-line bg-elevated p-4 text-sm lg:sticky lg:top-24 lg:mt-0">
              <p className="font-semibold text-fg">Summary</p>
              <dl className="mt-3 space-y-3">
                <div><dt className="text-xs text-muted">From</dt><dd className="mt-0.5 break-all font-mono text-[12.5px] text-fg">{sourceKind === 'local' ? local.info?.path : sourceName}</dd></div>
                <div><dt className="text-xs text-muted">To</dt><dd className="mt-0.5 break-all font-mono text-[12.5px] text-fg">{destKind === 'git' ? gitDest.checked?.url : destName}</dd></div>
                <div>
                  <dt className="text-xs text-muted">Branches</dt>
                  <dd><ul className="mt-0.5 space-y-0.5 font-mono text-[12.5px] text-fg">{mappings.map((m) => <li key={m.source} className="break-all">{m.source}{m.destination !== m.source && <span className="text-muted"> → {m.destination}</span>}</li>)}</ul></dd>
                </div>
                <div><dt className="text-xs text-muted">When</dt><dd className="mt-0.5 text-fg">{describeSchedule(schedule)}</dd></div>
              </dl>
              <p className="mt-4 border-t border-line pt-3 text-[12.5px] leading-relaxed text-muted">Fast-forward only: if the backup ever has commits the source doesn't, GitVault stops and asks you. It never overwrites or deletes.</p>
            </aside>
          </div>
        )}

        {(issuesFor(step).length > 0 || (step === 3 && (v?.warnings.length ?? 0) > 0)) && (
          <div className="mt-5 space-y-2">
            {issuesFor(step).filter((i) => !/^mappings\.\d+/.test(i.path)).map((i, k) => <Alert key={k} kind="error">{i.message}</Alert>)}
            {step === 3 && v?.warnings.map((w, k) => <Alert key={`w${k}`} kind="warn">{w.message}</Alert>)}
          </div>
        )}
        {saveError && <div className="mt-5"><Alert kind="error" title="Could not create the job">{saveError}</Alert></div>}

        <div className="-mx-4 -mb-4 mt-6 flex justify-between gap-2 rounded-b-card border-t border-line bg-elevated px-4 py-3 max-md:sticky max-md:bottom-[var(--tabbar)] max-md:z-sticky max-md:bg-[var(--glass-strong)] max-md:backdrop-blur-xl max-md:[&>button:last-child]:flex-1 sm:-mx-5 sm:-mb-5 sm:px-5">
          <Button variant="secondary" disabled={step === 0} onClick={() => goTo(step - 1)}><Icon name="chevronLeft" className="h-4 w-4" />Back</Button>
          {step < 3 ? (
            <Button disabled={!canNext} onClick={() => goTo(step + 1)}>Next<Icon name="chevronRight" className="h-4 w-4" /></Button>
          ) : (
            <Button loading={saving} disabled={!v?.valid || validation.isFetching || !authorizedBy.trim()} onClick={() => void save()}>Create job</Button>
          )}
        </div>
      </Card>
    </div>
  );
}

function KindToggle<K extends string>({ value, onChange, options, label }: { value: K; onChange: (k: K) => void; options: [K, string, IconName][]; label: string }) {
  return (
    <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label={label}>
      {options.map(([k, text, icon]) => (
        <button key={k} type="button" role="radio" aria-checked={value === k} onClick={() => onChange(k)}
          className={cn('flex h-11 cursor-pointer items-center gap-2.5 rounded-xl border px-3.5 text-left text-sm transition-colors',
            value === k ? 'border-accent bg-accent-soft font-semibold text-fg' : 'border-line bg-surface text-muted hover:border-line-strong hover:text-fg')}>
          {text}
          <Icon name={icon} className={cn('ml-auto h-4 w-4', value === k ? 'text-accent-text' : 'text-subtle')} />
        </button>
      ))}
    </div>
  );
}
