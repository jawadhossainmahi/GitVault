import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import type { Branch, Repository, Schedule } from '@gitvault/contracts';
import { api, errorMessage } from '../lib/api';
import { browserTimeZone, relativeTime } from '../lib/format';
import { keys, useCredentials } from '../lib/queries';
import { Alert, Badge, Button, Input, Loading, Select, cn } from './ui';

export function CredentialSelect({ value, onChange, id }: { value: number | null; onChange: (id: number) => void; id?: string }) {
  const q = useCredentials();
  if (q.isPending) return <Loading label="Loading tokens…" />;
  if (q.isError) return <Alert kind="error">{errorMessage(q.error)}</Alert>;
  if (q.data.length === 0) return <Alert kind="warn">No tokens yet. Add one under Credentials first.</Alert>;
  return (
    <Select id={id} value={value ?? ''} onChange={(e) => onChange(Number(e.target.value))}>
      <option value="" disabled>Choose a token…</option>
      {q.data.map((c) => <option key={c.id} value={c.id} disabled={c.expired}>{c.label} ({c.githubLogin}){c.expired ? ' — expired' : ''}</option>)}
    </Select>
  );
}

/** Lists repositories visible to a token, with search and "paste a URL" for repos not in the list. */
export function RepoPicker({ credentialId, value, onChange, needPush }: { credentialId: number; value: number | null; onChange: (r: Repository) => void; needPush?: boolean }) {
  const qc = useQueryClient();
  const [search, setSearch] = useState('');
  const [url, setUrl] = useState('');
  const [urlError, setUrlError] = useState<string | null>(null);
  const [resolving, setResolving] = useState(false);
  const q = useQuery({
    queryKey: keys.repos(credentialId),
    queryFn: () => api.get<{ items: Repository[]; cachedAt: string }>(`/credentials/${credentialId}/repositories`),
  });
  const refresh = async () => {
    const r = await api.get<{ items: Repository[]; cachedAt: string }>(`/credentials/${credentialId}/repositories?refresh=true`);
    qc.setQueryData(keys.repos(credentialId), r);
  };
  const items = useMemo(() => {
    const s = search.trim().toLowerCase();
    return (q.data?.items ?? []).filter((r) => !s || r.fullName.toLowerCase().includes(s));
  }, [q.data, search]);

  const resolve = async () => {
    setUrlError(null);
    setResolving(true);
    try {
      const r = await api.post<Repository>('/discovery/resolve', { credentialId, url });
      onChange(r);
      setUrl('');
    } catch (e) {
      setUrlError(errorMessage(e));
    } finally {
      setResolving(false);
    }
  };

  if (q.isPending) return <Loading label="Asking GitHub for repositories…" />;
  if (q.isError) return <Alert kind="error" title="Could not list repositories">{errorMessage(q.error)}</Alert>;

  return (
    <div className="space-y-3">
      <div className="flex gap-2">
        <Input placeholder="Search repositories…" value={search} onChange={(e) => setSearch(e.target.value)} />
        <Button variant="secondary" onClick={() => void refresh()} title={`Cached ${relativeTime(q.data.cachedAt)}`}>Refresh</Button>
      </div>
      <ul className="max-h-72 divide-y divide-slate-100 overflow-y-auto rounded-md border border-slate-200 dark:divide-slate-800 dark:border-slate-800" role="listbox">
        {items.length === 0 && <li className="px-3 py-4 text-sm text-slate-500">No matching repositories.</li>}
        {items.map((r) => {
          const blocked = r.archived ? 'archived' : needPush && !r.permissions.push ? 'no write access' : null;
          return (
            <li key={r.githubId}>
              <button
                type="button"
                role="option"
                aria-selected={value === r.githubId}
                disabled={!!blocked}
                onClick={() => onChange(r)}
                className={cn('flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm disabled:cursor-not-allowed disabled:opacity-50',
                  value === r.githubId ? 'bg-brand-50 dark:bg-brand-800/30' : 'hover:bg-slate-50 dark:hover:bg-slate-800/50')}
              >
                <span className="min-w-0 truncate font-mono">{r.fullName}</span>
                <span className="flex shrink-0 gap-1">
                  {blocked && <Badge tone="slate">{blocked}</Badge>}
                  <Badge tone={r.visibility === 'public' ? 'amber' : 'slate'}>{r.visibility}</Badge>
                  <Badge tone={r.ownership === 'owned' ? 'green' : 'blue'}>{r.ownership}</Badge>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      <details className="text-sm">
        <summary className="cursor-pointer text-slate-600 dark:text-slate-400">Not in the list? Paste its GitHub URL</summary>
        <div className="mt-2 flex gap-2">
          <Input placeholder="https://github.com/owner/repo" value={url} onChange={(e) => setUrl(e.target.value)} />
          <Button variant="secondary" loading={resolving} disabled={!url.trim()} onClick={() => void resolve()}>Find</Button>
        </div>
        {urlError && <p className="mt-1 text-sm text-red-600">{urlError}</p>}
      </details>
    </div>
  );
}

export interface MappingRow { source: string; destination: string }
export const SHARED_PREFIX = 'gitvault/';
export const defaultDestination = (branch: string, ownership: 'owned' | 'shared') => (ownership === 'shared' ? `${SHARED_PREFIX}${branch}` : branch);

/** Choose source branches and where each one lands in the destination. */
/** Either a GitHub repository (credentialId + githubId: branches are fetched) or a ready list (`branches`). */
export function BranchPicker({ credentialId, githubId, branches, ownership, value, onChange, issues }: {
  credentialId?: number; githubId?: number; branches?: { name: string; isDefault: boolean }[];
  ownership: 'owned' | 'shared'; value: MappingRow[]; onChange: (m: MappingRow[]) => void; issues?: Record<number, string>;
}) {
  const [search, setSearch] = useState('');
  const fetched = useQuery({
    queryKey: keys.branches(credentialId ?? 0, githubId ?? 0),
    queryFn: () => api.get<{ items: Branch[]; cachedAt: string }>(`/credentials/${credentialId}/repositories/${githubId}/branches`),
    enabled: !branches && !!credentialId && !!githubId,
  });
  const q = branches
    ? { isPending: false, isError: false, error: null, data: { items: branches.map((b): Pick<Branch, 'name' | 'isDefault' | 'selectable' | 'reason'> => ({ ...b, selectable: true, reason: null })) } }
    : fetched;
  const selected = new Map(value.map((m) => [m.source, m]));
  const toggle = (b: string) => {
    if (selected.has(b)) onChange(value.filter((m) => m.source !== b));
    else onChange([...value, { source: b, destination: defaultDestination(b, ownership) }]);
  };
  const setDest = (src: string, dest: string) => onChange(value.map((m) => (m.source === src ? { ...m, destination: dest } : m)));
  const items = (q.data?.items ?? []).filter((b) => !search || b.name.toLowerCase().includes(search.toLowerCase()));

  if (q.isPending) return <Loading label="Loading branches…" />;
  if (q.isError) return <Alert kind="error" title="Could not list branches">{errorMessage(q.error)}</Alert>;

  return (
    <div className="space-y-3">
      {ownership === 'shared' && (
        <Alert kind="info">The destination is not yours, so backups go to branches named <code>{SHARED_PREFIX}…</code>. GitVault never touches the other branches there.</Alert>
      )}
      <Input placeholder="Filter branches…" value={search} onChange={(e) => setSearch(e.target.value)} />
      <div className="max-h-96 divide-y divide-slate-100 overflow-y-auto rounded-md border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
        {items.map((b) => {
          const m = selected.get(b.name);
          const idx = value.findIndex((x) => x.source === b.name);
          return (
            <div key={b.name} className="flex flex-wrap items-center gap-3 px-3 py-2 text-sm">
              <label className={cn('flex min-w-0 flex-1 items-center gap-2', !b.selectable && 'opacity-50')}>
                <input type="checkbox" checked={!!m} disabled={!b.selectable && !m} onChange={() => toggle(b.name)} />
                <span className="truncate font-mono">{b.name}</span>
                {b.isDefault && <Badge tone="blue">default</Badge>}
                {b.reason && <span className="text-xs text-slate-500">{b.reason}</span>}
              </label>
              {m && (
                <div className="flex items-center gap-2">
                  <span className="text-slate-400">→</span>
                  <Input className="h-8 w-56 font-mono" value={m.destination} onChange={(e) => setDest(b.name, e.target.value)} aria-label={`Destination for ${b.name}`} aria-invalid={idx >= 0 && !!issues?.[idx]} />
                </div>
              )}
              {idx >= 0 && issues?.[idx] && <p className="w-full text-xs text-red-600">{issues[idx]}</p>}
            </div>
          );
        })}
        {items.length === 0 && <p className="px-3 py-4 text-sm text-slate-500">No branches.</p>}
      </div>
      <p className="text-xs text-slate-500">{value.length} selected. Each run copies the whole branch history (including teammates' commits), fast-forward only.</p>
    </div>
  );
}

const PRESETS = [60, 180, 360, 720, 1440];

export function ScheduleEditor({ value, onChange }: { value: Schedule; onChange: (s: Schedule) => void }) {
  const tz = browserTimeZone();
  const [kind, setKind] = useState<Schedule['kind']>(value.kind);
  useEffect(() => setKind(value.kind), [value.kind]);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2" role="radiogroup">
        {([['interval', 'Every N hours'], ['daily', 'Once a day'], ['cron', 'Cron (advanced)']] as const).map(([k, label]) => (
          <Button key={k} size="sm" variant={kind === k ? 'primary' : 'secondary'} role="radio" aria-checked={kind === k}
            onClick={() => {
              setKind(k);
              onChange(k === 'interval' ? { kind: 'interval', minutes: 360 } : k === 'daily' ? { kind: 'daily', time: '02:00', tz } : { kind: 'cron', expression: '0 */6 * * *', tz });
            }}>{label}</Button>
        ))}
      </div>
      {value.kind === 'interval' && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          Every
          <Select className="h-9 w-auto" value={PRESETS.includes(value.minutes) ? value.minutes : 'custom'}
            onChange={(e) => e.target.value !== 'custom' && onChange({ kind: 'interval', minutes: Number(e.target.value) })}>
            {PRESETS.map((m) => <option key={m} value={m}>{m >= 1440 ? `${m / 1440} day` : `${m / 60} hour${m === 60 ? '' : 's'}`}</option>)}
            {!PRESETS.includes(value.minutes) && <option value="custom">{value.minutes} minutes</option>}
          </Select>
          <span className="text-slate-500">or</span>
          <Input type="number" min={15} max={10080} className="h-9 w-24" value={value.minutes}
            onChange={(e) => onChange({ kind: 'interval', minutes: Number(e.target.value) || 15 })} aria-label="Minutes" /> minutes
        </div>
      )}
      {value.kind === 'daily' && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          At <Input type="time" className="h-9 w-32" value={value.time} onChange={(e) => onChange({ ...value, time: e.target.value })} />
          <Input className="h-9 w-56" value={value.tz} onChange={(e) => onChange({ ...value, tz: e.target.value })} aria-label="Time zone" />
        </div>
      )}
      {value.kind === 'cron' && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <Input className="h-9 w-48 font-mono" value={value.expression} onChange={(e) => onChange({ ...value, expression: e.target.value })} aria-label="Cron expression" />
          <Input className="h-9 w-56" value={value.tz} onChange={(e) => onChange({ ...value, tz: e.target.value })} aria-label="Time zone" />
          <span className="text-xs text-slate-500">minute hour day month weekday; at most every 15 minutes</span>
        </div>
      )}
    </div>
  );
}
