import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { createCredentialRequest, type CreateCredentialRequest, type Credential } from '@gitvault/contracts';
import { Icon } from '../components/icons';
import { Menu } from '../components/menu';
import { useToast } from '../components/toast';
import { Alert, Badge, Button, Card, ConfirmDialog, Empty, ErrorState, Field, Input, Modal, PageHeader, SearchInput, SkeletonRows } from '../components/ui';
import { api, ApiError, applyFieldErrors, errorMessage } from '../lib/api';
import { date, dateTime, relativeTime } from '../lib/format';
import { keys, useCredentials } from '../lib/queries';

function TokenHelp() {
  return (
    <details className="group rounded-lg border border-line bg-elevated px-3.5 py-2.5 text-sm">
      <summary className="flex cursor-pointer list-none items-center gap-2 font-medium text-fg [&::-webkit-details-marker]:hidden">
        <Icon name="chevronRight" className="h-3.5 w-3.5 text-muted transition-transform group-open:rotate-90" />How do I create a token?
      </summary>
      <div className="mt-2.5 space-y-2 pl-5 text-[13px] leading-relaxed text-muted">
        <p>On GitHub: <b className="text-fg">Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token</b>.</p>
        <ul className="list-disc space-y-1 pl-4">
          <li><b className="text-fg">Source token</b> (repositories you back up): <i>Contents: Read-only</i> and <i>Metadata: Read-only</i>.</li>
          <li><b className="text-fg">Destination token</b> (repositories that receive backups): <i>Contents: Read and write</i> and <i>Metadata: Read-only</i>.</li>
          <li>Choose <i>Only select repositories</i> when you can. Organizations may need to approve the token first.</li>
          <li>For another account's repositories where you are a collaborator, fine-grained tokens may not work; a classic token with the <code>repo</code> scope is the fallback.</li>
        </ul>
        <p>GitVault encrypts the token at rest and never shows it again. It is only ever sent to GitHub.</p>
      </div>
    </details>
  );
}

function AddCredentialModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [error, setError] = useState<string | null>(null);
  const form = useForm<CreateCredentialRequest>({ resolver: zodResolver(createCredentialRequest), defaultValues: { label: '', token: '' } });
  const close = () => { form.reset(); setError(null); onClose(); };
  const submit = form.handleSubmit(async (v) => {
    setError(null);
    try {
      await api.post('/credentials', v);
      await qc.invalidateQueries({ queryKey: keys.credentials });
      toast.success(<>Token <b>{v.label}</b> checked with GitHub and saved.</>);
      close();
    } catch (e) {
      if (!applyFieldErrors(e, form.setError as never)) setError(errorMessage(e));
    }
  });
  const busy = form.formState.isSubmitting;
  return (
    <Modal open={open} onClose={close} title="Add a GitHub token" description="GitVault checks the token with GitHub before saving it, encrypted." size="md"
      busy={busy} dirty={form.formState.isDirty}
      footer={<>
        <Button variant="secondary" onClick={close} disabled={busy}>Cancel</Button>
        <Button type="submit" form="add-token-form" loading={busy}>Check and save</Button>
      </>}>
      <form id="add-token-form" onSubmit={submit} className="space-y-4" noValidate autoComplete="off">
        {error && <Alert kind="error">{error}</Alert>}
        <Field label="Label" htmlFor="label" error={form.formState.errors.label?.message} hint='A name you will recognise, e.g. "Company (read)" or "Personal (write)".'>
          <Input id="label" autoFocus {...form.register('label')} />
        </Field>
        <Field label="Token" htmlFor="token" error={form.formState.errors.token?.message} hint="Fine-grained (github_pat_…) or classic (ghp_…).">
          <Input id="token" type="password" autoComplete="off" spellCheck={false} placeholder="github_pat_…" className="font-mono" {...form.register('token')} />
        </Field>
        <TokenHelp />
      </form>
    </Modal>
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
  const submit = () => { if (token.trim().length >= 20 && !m.isPending) { setError(null); m.mutate(!!identity); } };
  return (
    <Modal open onClose={onClose} title="Replace token" description={<>For <b className="text-fg">{cred.label}</b>. Jobs that use it switch to the new token.</>} size="md"
      busy={m.isPending} dirty={!result && token.length > 0}
      footer={result ? <Button onClick={onClose}>Done</Button> : (
        <>
          <Button variant="secondary" onClick={onClose} disabled={m.isPending}>Cancel</Button>
          <Button variant={identity ? 'danger' : 'primary'} loading={m.isPending} disabled={token.trim().length < 20} onClick={submit}>
            {identity ? 'Use the new account' : 'Check and replace'}
          </Button>
        </>
      )}>
      {result ? (
        result.length === 0 ? <Alert kind="success" title="Token replaced">Jobs keep running with the new token.</Alert> : (
          <Alert kind="warn" title="Token replaced. Some jobs were paused for review:">
            <ul className="list-disc pl-4">{result.map((j) => <li key={j.name}><b>{j.name}</b>: {j.reason}</li>)}</ul>
          </Alert>
        )
      ) : (
        <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); submit(); }}>
          <p className="text-sm text-muted">Use this when the old token expired or was revoked.</p>
          {error && <Alert kind="error">{error}</Alert>}
          {identity && (
            <Alert kind="warn" title="Different GitHub account">
              The new token belongs to <b>{identity.next}</b>, not <b>{identity.current}</b>. Jobs whose access depends on the account
              (for example shared destinations) will be paused until you review them.
            </Alert>
          )}
          <Field label="New token" htmlFor="newtoken">
            <Input id="newtoken" type="password" autoFocus autoComplete="off" spellCheck={false} className="font-mono" value={token} onChange={(e) => { setToken(e.target.value); setIdentity(null); }} />
          </Field>
        </form>
      )}
    </Modal>
  );
}

function RenameModal({ cred, onClose }: { cred: Credential; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [label, setLabel] = useState(cred.label);
  const rename = useMutation({
    mutationFn: () => api.patch(`/credentials/${cred.id}`, { label: label.trim(), expectedUpdatedAt: cred.updatedAt }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: keys.credentials }); toast.success('Token renamed.'); onClose(); },
  });
  const valid = label.trim().length > 0 && label.trim() !== cred.label;
  return (
    <Modal open onClose={onClose} title="Rename token" size="sm" busy={rename.isPending} dirty={label !== cred.label}
      footer={<>
        <Button variant="secondary" onClick={onClose} disabled={rename.isPending}>Cancel</Button>
        <Button type="submit" form="rename-form" disabled={!valid} loading={rename.isPending}>Save</Button>
      </>}>
      <form id="rename-form" className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (valid && !rename.isPending) rename.mutate(); }}>
        {rename.isError && <Alert kind="error">{errorMessage(rename.error)}</Alert>}
        <Field label="Label" htmlFor="rename-label"><Input id="rename-label" autoFocus value={label} maxLength={100} onChange={(e) => setLabel(e.target.value)} /></Field>
      </form>
    </Modal>
  );
}

function expiryBadge(c: Credential) {
  if (c.expired) return <Badge tone="danger" icon="xCircle">Expired</Badge>;
  if (c.expiringSoon) return <Badge tone="warning" icon="clock" title={dateTime(c.expiresAt)}>Expires {relativeTime(c.expiresAt)}</Badge>;
  if (c.expiresAt) return <Badge tone="success" icon="checkCircle" title={dateTime(c.expiresAt)}>Valid until {date(c.expiresAt)}</Badge>;
  return <Badge tone="warning" icon="alert" title="Tokens without an expiry date stay valid until revoked">No expiry date</Badge>;
}

function CredentialRow({ c }: { c: Credential }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [dialog, setDialog] = useState<'rotate' | 'rename' | 'delete' | null>(null);
  const revalidate = useMutation({
    mutationFn: () => api.post(`/credentials/${c.id}/revalidate`),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: keys.credentials }); toast.success(<>Token <b>{c.label}</b> is valid.</>); },
    onError: (e) => toast.error(<>Token <b>{c.label}</b>: {errorMessage(e)}</>),
  });

  return (
    <li className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center sm:px-5">
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-sunken text-muted"><Icon name="github" className="h-[18px] w-[18px]" /></span>
        <div className="min-w-0">
          <p className="truncate font-semibold text-fg">{c.label}</p>
          <p className="mt-0.5 truncate text-[13px] text-muted">
            GitHub user <span className="font-medium text-fg">{c.githubLogin}</span> · {c.tokenType} token <span className="font-mono">…{c.tokenLast4}</span>
          </p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {expiryBadge(c)}
            <Badge>Used by {c.usedByJobs} job{c.usedByJobs === 1 ? '' : 's'}</Badge>
            <Badge title={dateTime(c.lastValidatedAt)}>Checked {relativeTime(c.lastValidatedAt)}</Badge>
            {c.scopes && c.scopes.length > 0 && <Badge title={c.scopes.join(', ')}>Scopes: {c.scopes.join(', ')}</Badge>}
          </div>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5 max-sm:[&>button]:flex-1 sm:self-center">
        <Button size="sm" variant="secondary" loading={revalidate.isPending} onClick={() => revalidate.mutate()}>
          {!revalidate.isPending && <Icon name="refresh" className="h-3.5 w-3.5" />}Test
        </Button>
        <Button size="sm" variant="secondary" onClick={() => setDialog('rotate')}>Replace token</Button>
        <Menu label={`More actions for ${c.label}`} triggerClassName="h-8 w-8 touch:h-10 touch:w-10 rounded-lg text-muted hover:bg-hover-strong hover:text-fg" trigger={<Icon name="more" className="h-4 w-4" />}
          items={[
            { label: 'Rename', icon: 'edit', onSelect: () => setDialog('rename') },
            'separator',
            { label: 'Delete token', icon: 'trash', danger: true, onSelect: () => setDialog('delete') },
          ]} />
      </div>
      {dialog === 'rotate' && <RotateModal cred={c} onClose={() => setDialog(null)} />}
      {dialog === 'rename' && <RenameModal cred={c} onClose={() => setDialog(null)} />}
      <ConfirmDialog open={dialog === 'delete'} onClose={() => setDialog(null)} title="Delete token?" confirmLabel="Delete token" icon="trash"
        onConfirm={async () => { await api.delete(`/credentials/${c.id}`); await qc.invalidateQueries({ queryKey: keys.credentials }); toast.success(<>Token <b>{c.label}</b> deleted.</>); }}>
        <p>The token <b>{c.label}</b> is erased from GitVault. Nothing changes on GitHub; revoke it there too if you no longer need it.</p>
        {c.usedByJobs > 0 && <Alert kind="warn">{c.usedByJobs} job{c.usedByJobs === 1 ? ' uses' : 's use'} this token. GitVault refuses to delete it until those jobs use another token or are deleted.</Alert>}
      </ConfirmDialog>
    </li>
  );
}

export function CredentialsPage() {
  const q = useCredentials();
  const [adding, setAdding] = useState(false);
  const [search, setSearch] = useState('');
  const term = search.trim().toLowerCase();
  const shown = (q.data ?? []).filter((c) => !term || `${c.label} ${c.githubLogin} ${c.tokenType} ${c.tokenLast4}`.toLowerCase().includes(term));
  return (
    <>
      <PageHeader
        title="GitHub accounts"
        description="Access tokens for GitHub sources and destinations. Folders on this computer and git URLs use your own git login and need no token."
        actions={<Button onClick={() => setAdding(true)}><Icon name="plus" className="h-4 w-4" />Add token</Button>}
      />
      {(q.data?.length ?? 0) > 0 && (
        <SearchInput value={search} onChange={setSearch} placeholder="Search label or GitHub user" label="Search credentials" className="mb-4 w-full sm:w-80" />
      )}
      <Card flush>
        {q.isPending ? <SkeletonRows rows={2} /> : q.isError ? <ErrorState title="Could not load tokens" error={q.error} onRetry={() => void q.refetch()} retrying={q.isFetching} />
          : q.data.length === 0 ? (
            <Empty title="No GitHub tokens yet" icon="github" action={<Button onClick={() => setAdding(true)}><Icon name="plus" className="h-4 w-4" />Add token</Button>}>
              Add a token that can read the repositories you back up and one that can write to your backup repositories. One token can do both.
            </Empty>
          ) : shown.length === 0 ? <Empty title="No tokens match" icon="search" compact>Try another search.</Empty>
          : <ul className="divide-y divide-line">{shown.map((c) => <CredentialRow key={c.id} c={c} />)}</ul>}
      </Card>
      <AddCredentialModal open={adding} onClose={() => setAdding(false)} />
    </>
  );
}
