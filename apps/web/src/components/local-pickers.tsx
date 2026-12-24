import { useState, type ReactNode } from 'react';
import type { GitCheckResponse, LocalInspectResponse } from '@gitvault/contracts';
import { api, errorMessage } from '../lib/api';
import { Alert, Badge, Button, Field, Input, Select, cn } from './ui';

export interface LocalSourceState {
  path: string;
  info: LocalInspectResponse | null;
  refMode: 'remote' | 'local';
  remote: string;
  fetchFirst: boolean;
  watchChanges: boolean;
}
export const emptyLocalSource: LocalSourceState = { path: '', info: null, refMode: 'remote', remote: 'origin', fetchFirst: true, watchChanges: true };

/** Branch names a local source offers for the chosen mode and remote. */
export function localBranches(s: LocalSourceState): { name: string; isDefault: boolean }[] {
  if (!s.info) return [];
  const list = s.refMode === 'remote'
    ? s.info.remoteBranches.filter((b) => b.remote === s.remote).map((b) => b.name)
    : s.info.localBranches.map((b) => b.name);
  return list.sort().map((name) => ({ name, isDefault: name === s.info!.currentBranch }));
}

function Choice({ checked, onChange, title, children }: { checked: boolean; onChange: () => void; title: string; children: ReactNode }) {
  return (
    <label className={cn('flex cursor-pointer gap-3 rounded-md border p-3 text-sm', checked ? 'border-brand-600 bg-brand-50 dark:bg-brand-800/20' : 'border-slate-200 dark:border-slate-800')}>
      <input type="radio" className="mt-1" checked={checked} onChange={onChange} />
      <span><b>{title}</b><span className="block text-slate-600 dark:text-slate-400">{children}</span></span>
    </label>
  );
}

/** A git clone on this computer. GitVault reads it with your own git login; no token needed. */
export function LocalSourcePicker({ value, onChange }: { value: LocalSourceState; onChange: (s: LocalSourceState) => void }) {
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const check = async () => {
    setError(null);
    setChecking(true);
    try {
      const info = await api.post<LocalInspectResponse>('/local/inspect', { path: value.path });
      const remote = info.remotes.some((r) => r.name === value.remote) ? value.remote : (info.remotes[0]?.name ?? 'origin');
      onChange({ ...value, path: info.path, info, remote, refMode: info.remotes.length === 0 ? 'local' : value.refMode });
    } catch (e) {
      onChange({ ...value, info: null });
      setError(errorMessage(e));
    } finally {
      setChecking(false);
    }
  };
  const info = value.info;

  return (
    <div className="space-y-4">
      <Field label="Folder of the cloned repository" htmlFor="local-path" hint="The full path, e.g. /home/you/projects/app. GitVault uses your own git login (SSH key or saved credentials) for it.">
        <div className="flex gap-2">
          <Input id="local-path" className="font-mono" placeholder="/home/you/projects/app" value={value.path}
            onChange={(e) => onChange({ ...value, path: e.target.value, info: null })}
            onKeyDown={(e) => { if (e.key === 'Enter' && value.path.trim()) void check(); }} />
          <Button variant="secondary" loading={checking} disabled={!value.path.trim()} onClick={() => void check()}>Check</Button>
        </div>
      </Field>
      {error && <Alert kind="error">{error}</Alert>}
      {info && (
        <>
          <Alert kind="info">
            Found <b className="font-mono">{info.path}</b>{info.bare && <> (bare)</>}
            {info.currentBranch && <> · on <code>{info.currentBranch}</code></>}
            {' · '}{info.localBranches.length} local branch(es), {info.remotes.length} remote(s)
          </Alert>
          <div className="space-y-2">
            <p className="text-sm font-medium">What should be backed up?</p>
            <Choice checked={value.refMode === 'remote'} onChange={() => onChange({ ...value, refMode: 'remote' })} title="The server's branches (recommended)">
              Your clone's copy of the remote, such as <code>origin/main</code>. It holds everyone's pushed commits and isn't affected by your unpushed work.
            </Choice>
            <Choice checked={value.refMode === 'local'} onChange={() => onChange({ ...value, refMode: 'local', fetchFirst: false })} title="My local branches">
              Branches in this folder, such as <code>main</code>, including commits you haven't pushed yet. A rebase or reset of a branch makes it "Needs attention".
            </Choice>
          </div>
          {value.refMode === 'remote' && (
            info.remotes.length === 0
              ? <Alert kind="warn">This folder has no remotes. Choose "My local branches".</Alert>
              : (
                <div className="space-y-3">
                  <Field label="Remote" htmlFor="local-remote">
                    <Select id="local-remote" value={value.remote} onChange={(e) => onChange({ ...value, remote: e.target.value })}>
                      {info.remotes.map((r) => <option key={r.name} value={r.name}>{r.name} — {r.url}</option>)}
                    </Select>
                  </Field>
                  <label className="flex items-start gap-2 text-sm">
                    <input type="checkbox" className="mt-1" checked={value.fetchFirst} onChange={(e) => onChange({ ...value, fetchFirst: e.target.checked })} />
                    <span>Run <code>git fetch {value.remote}</code> in this folder before each scheduled backup, so teammates' new commits are included. It only updates <code>{value.remote}/*</code>; your branches and files are not touched.</span>
                  </label>
                </div>
              )
          )}
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={value.watchChanges} onChange={(e) => onChange({ ...value, watchChanges: e.target.checked })} />
            <span>Back up automatically within about a minute when a selected branch gets new commits (after you commit, pull or fetch). The schedule still runs as a safety net.</span>
          </label>
        </>
      )}
    </div>
  );
}

export interface GitDestinationState { url: string; checked: GitCheckResponse | null; ownership: 'owned' | 'shared' }
export const emptyGitDestination: GitDestinationState = { url: '', checked: null, ownership: 'owned' };

/** Any git URL (SSH or HTTPS) your own git login can push to. */
export function GitDestinationPicker({ value, onChange }: { value: GitDestinationState; onChange: (s: GitDestinationState) => void }) {
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const check = async () => {
    setError(null);
    setChecking(true);
    try {
      const checked = await api.post<GitCheckResponse>('/git/check', { url: value.url });
      onChange({ ...value, url: checked.url, checked });
    } catch (e) {
      onChange({ ...value, checked: null });
      setError(errorMessage(e));
    } finally {
      setChecking(false);
    }
  };
  return (
    <div className="space-y-4">
      <Field label="Backup repository URL" htmlFor="git-url" hint="SSH (git@github.com:you/backup.git) or HTTPS. Create an empty private repository first. Never put a password or token in the URL.">
        <div className="flex gap-2">
          <Input id="git-url" className="font-mono" placeholder="git@github.com:you/app-backup.git" value={value.url}
            onChange={(e) => onChange({ ...value, url: e.target.value, checked: null })}
            onKeyDown={(e) => { if (e.key === 'Enter' && value.url.trim()) void check(); }} />
          <Button variant="secondary" loading={checking} disabled={!value.url.trim()} onClick={() => void check()}>Check</Button>
        </div>
      </Field>
      {error && <Alert kind="error">{error}</Alert>}
      {value.checked && (
        <>
          <Alert kind="info">Your git login can reach <b className="font-mono">{value.checked.name}</b> · {value.checked.branches.length === 0 ? 'empty repository' : `${value.checked.branches.length} branch(es)`}.</Alert>
          <div className="space-y-2">
            <p className="text-sm font-medium">Is this repository yours?</p>
            <div className="flex flex-wrap gap-4 text-sm">
              <label className="flex items-center gap-2"><input type="radio" checked={value.ownership === 'owned'} onChange={() => onChange({ ...value, ownership: 'owned' })} /> Yes, it's mine <Badge tone="green">owned</Badge></label>
              <label className="flex items-center gap-2"><input type="radio" checked={value.ownership === 'shared'} onChange={() => onChange({ ...value, ownership: 'shared' })} /> No, I'm a collaborator <Badge tone="blue">shared</Badge></label>
            </div>
          </div>
          <Alert kind="warn">GitVault can't check whether this repository is private. Make sure it is before backing up company or client code.</Alert>
        </>
      )}
    </div>
  );
}
