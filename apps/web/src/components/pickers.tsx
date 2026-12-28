import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import type { Branch, Repository, Schedule } from '@gitvault/contracts';
import { api, errorMessage } from '../lib/api';
import { browserTimeZone, relativeTime } from '../lib/format';
import { keys, useCredentials } from '../lib/queries';
import { Icon } from './icons';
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
      <ul className="max-h-72 divide-y divide-line overflow-y-auto rounded-xl border border-line bg-surface" role="listbox" aria-label="Repositories">
        {items.length === 0 && <li className="px-3 py-4 text-sm text-muted">No matching repositories.</li>}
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
                className={cn('flex w-full cursor-pointer items-center justify-between gap-3 px-3 py-2.5 text-left text-sm touch:py-3 max-sm:flex-col max-sm:items-start max-sm:gap-1.5 transition-colors disabled:cursor-not-allowed disabled:opacity-50',
                  value === r.githubId ? 'bg-accent-soft' : 'hover:bg-hover')}
              >
                <span className="flex min-w-0 max-w-full items-center gap-2">{value === r.githubId && <Icon name="check" className="h-3.5 w-3.5 shrink-0 text-accent-text" />}<span className="min-w-0 truncate font-mono text-[13px] text-fg">{r.fullName}</span></span>
                <span className="flex shrink-0 gap-1">
                  {blocked && <Badge>{blocked}</Badge>}
                  <Badge tone={r.visibility === 'public' ? 'warning' : 'neutral'}>{r.visibility}</Badge>
                  <Badge tone={r.ownership === 'owned' ? 'success' : 'info'}>{r.ownership}</Badge>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      <details className="text-sm">
        <summary className="cursor-pointer touch:py-2.5 text-muted hover:text-fg">Not in the list? Paste its GitHub URL</summary>
        <div className="mt-2 flex gap-2">
          <Input placeholder="https://github.com/owner/repo" value={url} onChange={(e) => setUrl(e.target.value)} />
          <Button variant="secondary" loading={resolving} disabled={!url.trim()} onClick={() => void resolve()}>Find</Button>
        </div>
        {urlError && <p className="mt-1.5 text-[13px] text-danger-text" role="alert">{urlError}</p>}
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
      <div className="max-h-96 divide-y divide-line overflow-y-auto rounded-xl border border-line bg-surface">
        {items.map((b) => {
          const m = selected.get(b.name);
          const idx = value.findIndex((x) => x.source === b.name);
          return (
            <div key={b.name} className={cn('flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2 text-sm transition-colors', m ? 'bg-accent-soft/60' : 'hover:bg-hover')}>
              <label className={cn('flex min-h-8 min-w-0 flex-1 touch:min-h-11 max-sm:basis-full cursor-pointer items-center gap-2.5', !b.selectable && 'cursor-not-allowed opacity-50')}>
                <input type="checkbox" className="h-4 w-4 shrink-0 touch:h-5 touch:w-5" checked={!!m} disabled={!b.selectable && !m} onChange={() => toggle(b.name)} />
                <span className="truncate font-mono text-[13px] text-fg" title={b.name}>{b.name}</span>
                {b.isDefault && <Badge tone="info">default</Badge>}
                {b.reason && <span className="text-xs text-muted">{b.reason}</span>}
              </label>
              {m && (
                <div className="flex items-center gap-2 max-sm:mb-1 max-sm:w-full">
                  <Icon name="arrowRight" className="h-3.5 w-3.5 shrink-0 text-subtle" />
                  <Input className="h-8 w-48 font-mono max-sm:flex-1 sm:w-56" value={m.destination} onChange={(e) => setDest(b.name, e.target.value)} aria-label={`Destination for ${b.name}`} aria-invalid={idx >= 0 && !!issues?.[idx]} />
                </div>
              )}
              {idx >= 0 && issues?.[idx] && <p className="w-full pl-6.5 text-xs text-danger-text" role="alert">{issues[idx]}</p>}
            </div>
          );
        })}
        {items.length === 0 && <p className="px-3 py-4 text-sm text-muted">No branches match.</p>}
      </div>
      <p className="text-xs text-muted"><b className="font-medium text-fg">{value.length} selected.</b> Each run copies the whole branch history (including teammates' commits), fast-forward only.</p>
    </div>
  );
}

const PRESETS = [60, 180, 360, 720, 1440];

export function ScheduleEditor({ value, onChange }: { value: Schedule; onChange: (s: Schedule) => void }) {
  const tz = browserTimeZone();
  const [kind, setKind] = useState<Schedule['kind']>(value.kind);
  useEffect(() => setKind(value.kind), [value.kind]);
  // A minutes box only when asked for (or the saved interval isn't one of the presets).
  const [custom, setCustom] = useState(value.kind === 'interval' && !PRESETS.includes(value.minutes));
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
          <Select className="h-9 w-auto" aria-label="Interval" value={custom ? 'custom' : value.minutes}
            onChange={(e) => {
              if (e.target.value === 'custom') { setCustom(true); return; }
              setCustom(false);
              onChange({ kind: 'interval', minutes: Number(e.target.value) });
            }}>
            {PRESETS.map((m) => <option key={m} value={m}>{m >= 1440 ? `${m / 1440} day` : `${m / 60} hour${m === 60 ? '' : 's'}`}</option>)}
            <option value="custom">Custom…</option>
          </Select>
          {custom && <>
            <Input type="number" min={15} max={10080} className="h-9 w-24" value={value.minutes} autoFocus
              onChange={(e) => onChange({ kind: 'interval', minutes: Number(e.target.value) || 15 })} aria-label="Minutes" />
            <span>minutes</span><span className="text-xs text-muted">(15 or more)</span>
          </>}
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
          <span className="text-xs text-muted">minute hour day month weekday; at most every 15 minutes</span>
        </div>
      )}
    </div>
  );
}
