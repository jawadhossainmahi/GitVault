import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { createCredentialRequest, type CreateCredentialRequest, type Credential } from '@gitvault/contracts';
import { Alert, Badge, Button, Card, Empty, Field, Input, Loading, Modal, PageHeader } from '../components/ui';
import { api, ApiError, applyFieldErrors, errorMessage } from '../lib/api';
import { dateTime, relativeTime } from '../lib/format';
import { keys, useCredentials } from '../lib/queries';

function TokenHelp() {
  return (
    <details className="rounded-md border border-slate-200 px-4 py-3 text-sm dark:border-slate-800">
      <summary className="cursor-pointer font-medium">How do I create a token?</summary>
      <div className="mt-3 space-y-2 text-slate-600 dark:text-slate-400">
        <p>On GitHub: <b>Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token</b>.</p>
        <ul className="list-disc space-y-1 pl-5">
          <li><b>Source token</b> (repositories you back up): <i>Contents: Read-only</i> and <i>Metadata: Read-only</i>.</li>
          <li><b>Destination token</b> (repositories that receive backups): <i>Contents: Read and write</i> and <i>Metadata: Read-only</i>.</li>
          <li>Choose <i>Only select repositories</i> when you can. Organizations may need to approve the token first.</li>
          <li>For repositories of another account where you are a collaborator, fine-grained tokens may not work; a classic token with the <code>repo</code> scope is the fallback.</li>
        </ul>
        <p>GitVault encrypts the token at rest and never shows it again. It is only sent to GitHub.</p>
      </div>
    </details>
  );
}

function AddCredential({ onDone }: { onDone: () => void }) {
  const qc = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const form = useForm<CreateCredentialRequest>({ resolver: zodResolver(createCredentialRequest), defaultValues: { label: '', token: '' } });
  const submit = form.handleSubmit(async (v) => {
    setError(null);
    try {
      await api.post('/credentials', v);
      await qc.invalidateQueries({ queryKey: keys.credentials });
      form.reset();
      onDone();
    } catch (e) {
      if (!applyFieldErrors(e, form.setError as never)) setError(errorMessage(e));
    }
  });
  return (
    <form onSubmit={submit} className="space-y-4" noValidate autoComplete="off">
      {error && <Alert kind="error">{error}</Alert>}
      <Field label="Label" htmlFor="label" error={form.formState.errors.label?.message} hint='e.g. "Company (read)" or "Personal (write)"'>
        <Input id="label" {...form.register('label')} />
      </Field>
      <Field label="Token" htmlFor="token" error={form.formState.errors.token?.message} hint="Checked with GitHub before it is saved.">
        <Input id="token" type="password" autoComplete="off" spellCheck={false} placeholder="github_pat_…" {...form.register('token')} />
      </Field>
      <TokenHelp />
      <div className="flex justify-end"><Button type="submit" loading={form.formState.isSubmitting}>Check and save</Button></div>
    </form>
  );
}

function RotateModal({ cred, onClose }: { cred: Credential; onClose: () => void }) {
  const qc = useQueryClient();
  const [token, setToken] = useState('');
  const [identity, setIdentity] = useState<{ current: string; next: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ name: string; reason: string }[] | null>(null);
  const m = useMutation({
    mutationFn: (confirm: boolean) => api.post<{ disabledJobs: { name: string; reason: string }[] }>(`/credentials/${cred.id}/rotate`, { token, confirmIdentityChange: confirm }),
    onSuccess: (r) => { void qc.invalidateQueries(); setResult(r.disabledJobs); },
    onError: (e) => {
      if (e instanceof ApiError && e.reason === 'IDENTITY_CHANGE') {
        setIdentity({ current: String(e.details?.currentLogin), next: String(e.details?.newLogin) });
      } else setError(errorMessage(e));
    },
  });
  return (
    <Modal open onClose={onClose} title={`Replace token: ${cred.label}`}
      footer={result ? <Button onClick={onClose}>Done</Button> : (
        <>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button variant={identity ? 'danger' : 'primary'} loading={m.isPending} disabled={token.trim().length < 20} onClick={() => { setError(null); m.mutate(!!identity); }}>
            {identity ? 'Use the new account' : 'Check and replace'}
          </Button>
        </>
      )}>
      {result ? (
        result.length === 0 ? <Alert kind="success">Token replaced. Jobs keep running with the new token.</Alert> : (
          <Alert kind="warn" title="Token replaced. Some jobs were disabled for review:">
            <ul className="list-disc pl-5">{result.map((j) => <li key={j.name}><b>{j.name}</b>: {j.reason}</li>)}</ul>
          </Alert>
        )
      ) : (
        <div className="space-y-4">
          <p className="text-sm text-slate-600 dark:text-slate-400">Use this when the old token expired or was revoked. Jobs using it switch to the new one.</p>
          {error && <Alert kind="error">{error}</Alert>}
          {identity && (
            <Alert kind="warn" title="Different GitHub account">
              The new token belongs to <b>{identity.next}</b>, not <b>{identity.current}</b>. Jobs whose access depends on the account
              (e.g. shared destinations) will be disabled until you review them.
            </Alert>
          )}
          <Field label="New token" htmlFor="newtoken">
            <Input id="newtoken" type="password" autoComplete="off" value={token} onChange={(e) => { setToken(e.target.value); setIdentity(null); }} />
          </Field>
        </div>
      )}
    </Modal>
  );
}

function CredentialCard({ c }: { c: Credential }) {
  const qc = useQueryClient();
  const [rotating, setRotating] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [label, setLabel] = useState(c.label);
  const [msg, setMsg] = useState<{ kind: 'error' | 'success'; text: string } | null>(null);
  const done = () => void qc.invalidateQueries({ queryKey: keys.credentials });
  const revalidate = useMutation({ mutationFn: () => api.post(`/credentials/${c.id}/revalidate`), onSuccess: () => { done(); setMsg({ kind: 'success', text: 'Token is valid.' }); }, onError: (e) => setMsg({ kind: 'error', text: errorMessage(e) }) });
  const rename = useMutation({ mutationFn: () => api.patch(`/credentials/${c.id}`, { label, expectedUpdatedAt: c.updatedAt }), onSuccess: () => { done(); setRenaming(false); }, onError: (e) => setMsg({ kind: 'error', text: errorMessage(e) }) });
  const remove = useMutation({ mutationFn: () => api.delete(`/credentials/${c.id}`), onSuccess: done, onError: (e) => setMsg({ kind: 'error', text: errorMessage(e) }) });

  return (
    <div className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          {renaming ? (
            <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); rename.mutate(); }}>
              <Input value={label} onChange={(e) => setLabel(e.target.value)} className="h-8" autoFocus />
              <Button size="sm" type="submit" loading={rename.isPending}>Save</Button>
              <Button size="sm" variant="ghost" onClick={() => { setRenaming(false); setLabel(c.label); }}>Cancel</Button>
            </form>
          ) : <p className="font-medium">{c.label}</p>}
          <p className="mt-1 text-sm text-slate-500">
            GitHub user <b className="text-slate-700 dark:text-slate-300">{c.githubLogin}</b> · {c.tokenType} token ending in <code>…{c.tokenLast4}</code>
          </p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {c.expired ? <Badge tone="red">Expired</Badge> : c.expiringSoon ? <Badge tone="amber">Expires {relativeTime(c.expiresAt)}</Badge>
              : c.expiresAt ? <Badge>Expires {dateTime(c.expiresAt)}</Badge> : <Badge tone="amber">No expiry date</Badge>}
            <Badge>Used by {c.usedByJobs} job{c.usedByJobs === 1 ? '' : 's'}</Badge>
            <Badge>Checked {relativeTime(c.lastValidatedAt)}</Badge>
            {c.scopes && c.scopes.length > 0 && <Badge>scopes: {c.scopes.join(', ')}</Badge>}
          </div>
        </div>
        <div className="flex flex-wrap gap-1">
          <Button size="sm" variant="secondary" loading={revalidate.isPending} onClick={() => { setMsg(null); revalidate.mutate(); }}>Test</Button>
          <Button size="sm" variant="secondary" onClick={() => setRotating(true)}>Replace token</Button>
          <Button size="sm" variant="ghost" onClick={() => setRenaming(true)}>Rename</Button>
          <Button size="sm" variant="ghost" className="text-red-600" loading={remove.isPending}
            onClick={() => { setMsg(null); if (confirm(`Delete credential "${c.label}"? The token is erased from GitVault.`)) remove.mutate(); }}>Delete</Button>
        </div>
      </div>
      {msg && <div className="mt-3"><Alert kind={msg.kind}>{msg.text}</Alert></div>}
      {rotating && <RotateModal cred={c} onClose={() => setRotating(false)} />}
    </div>
  );
}

export function CredentialsPage() {
  const q = useCredentials();
  const [adding, setAdding] = useState(false);
  return (
    <>
      <PageHeader title="Credentials" subtitle="GitHub tokens GitVault uses to read sources and write backups." actions={<Button onClick={() => setAdding(true)}>Add token</Button>} />
      {q.isPending ? <Loading /> : q.isError ? <Alert kind="error">{errorMessage(q.error)}</Alert>
        : q.data.length === 0 ? (
          <Card><Empty title="No tokens yet"><p>Add one token that can read your source repositories and one that can write to your backup repositories (it can be the same token).</p></Empty></Card>
        ) : <div className="space-y-3">{q.data.map((c) => <CredentialCard key={c.id} c={c} />)}</div>}
      <Modal open={adding} onClose={() => setAdding(false)} title="Add a GitHub token">
        <AddCredential onDone={() => setAdding(false)} />
      </Modal>
    </>
  );
}
