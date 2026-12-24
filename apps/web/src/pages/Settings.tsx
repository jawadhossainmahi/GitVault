import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { changePasswordRequest, type AuditEntry, type ChangePasswordRequest } from '@gitvault/contracts';
import { Alert, Button, Card, Field, Input, Loading, Modal, PageHeader, Table, Td } from '../components/ui';
import { api, applyFieldErrors, downloadPost, errorMessage } from '../lib/api';
import { dateTime } from '../lib/format';
import { keys, useSettings } from '../lib/queries';

function RetentionCard() {
  const q = useSettings();
  const qc = useQueryClient();
  const [form, setForm] = useState({ runRetentionDays: 180, stepRetentionDays: 30, credentialExpiryWarningDays: 14 });
  const [msg, setMsg] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  useEffect(() => { if (q.data) setForm({ runRetentionDays: q.data.runRetentionDays, stepRetentionDays: q.data.stepRetentionDays, credentialExpiryWarningDays: q.data.credentialExpiryWarningDays }); }, [q.data]);
  const save = useMutation({
    mutationFn: () => api.patch('/settings', { ...form, expectedUpdatedAt: q.data!.updatedAt }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: keys.settings }); setMsg({ kind: 'success', text: 'Saved.' }); },
    onError: (e) => setMsg({ kind: 'error', text: errorMessage(e) }),
  });
  if (q.isPending) return <Card title="Retention"><Loading /></Card>;
  if (q.isError) return <Card title="Retention"><Alert kind="error">{errorMessage(q.error)}</Alert></Card>;
  const num = (k: keyof typeof form, label: string, min: number, max: number, hint: string) => (
    <Field label={label} htmlFor={k} hint={hint}>
      <Input id={k} type="number" min={min} max={max} value={form[k]} onChange={(e) => setForm({ ...form, [k]: Number(e.target.value) })} />
    </Field>
  );
  return (
    <Card title="Retention and warnings">
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); setMsg(null); save.mutate(); }}>
        <div className="grid gap-4 sm:grid-cols-3">
          {num('runRetentionDays', 'Keep run history (days)', 30, 3650, 'The latest successful run of each job is always kept.')}
          {num('stepRetentionDays', 'Keep run logs (days)', 7, 365, 'Detailed step logs.')}
          {num('credentialExpiryWarningDays', 'Warn before token expiry (days)', 1, 90, 'Dashboard banner.')}
        </div>
        {msg && <Alert kind={msg.kind}>{msg.text}</Alert>}
        <div className="flex justify-end"><Button type="submit" loading={save.isPending}>Save</Button></div>
      </form>
    </Card>
  );
}

function PasswordCard() {
  const [ok, setOk] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const form = useForm<ChangePasswordRequest>({ resolver: zodResolver(changePasswordRequest), defaultValues: { currentPassword: '', newPassword: '' } });
  const submit = form.handleSubmit(async (v) => {
    setOk(false); setError(null);
    try {
      await api.post('/auth/password', v);
      form.reset();
      setOk(true);
    } catch (e) {
      if (!applyFieldErrors(e, form.setError as never)) setError(errorMessage(e));
    }
  });
  return (
    <Card title="Change password">
      <form onSubmit={submit} className="space-y-4" noValidate>
        {ok && <Alert kind="success">Password changed. Other sessions were signed out.</Alert>}
        {error && <Alert kind="error">{error}</Alert>}
        <Field label="Current password" htmlFor="cur" error={form.formState.errors.currentPassword?.message}>
          <Input id="cur" type="password" autoComplete="current-password" {...form.register('currentPassword')} />
        </Field>
        <Field label="New password" htmlFor="new" error={form.formState.errors.newPassword?.message} hint="At least 12 characters.">
          <Input id="new" type="password" autoComplete="new-password" {...form.register('newPassword')} />
        </Field>
        <div className="flex justify-end"><Button type="submit" loading={form.formState.isSubmitting}>Change password</Button></div>
      </form>
    </Card>
  );
}

function BackupCard() {
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const download = async () => {
    setError(null); setBusy(true);
    try {
      await downloadPost('/system/backup', { password }, 'gitvault-backup.sqlite');
      setOpen(false); setPassword('');
    } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  };
  return (
    <Card title="GitVault database backup">
      <div className="space-y-3 text-sm text-slate-600 dark:text-slate-400">
        <p>Downloads GitVault's own configuration: jobs, run history and <b>encrypted</b> tokens. Your Git backups live on GitHub and are not part of this file.</p>
        <p>To restore it you also need the master key file, so keep a copy of the key somewhere safe and separate from this file.</p>
        <Button variant="secondary" onClick={() => setOpen(true)}>Download backup…</Button>
      </div>
      <Modal open={open} onClose={() => setOpen(false)} title="Confirm your password"
        footer={<><Button variant="secondary" onClick={() => setOpen(false)}>Cancel</Button><Button loading={busy} disabled={!password} onClick={() => void download()}>Download</Button></>}>
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void download(); }}>
          {error && <Alert kind="error">{error}</Alert>}
          <Field label="Password" htmlFor="bpw"><Input id="bpw" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus /></Field>
        </form>
      </Modal>
    </Card>
  );
}

function AuditCard() {
  const q = useQuery({ queryKey: keys.audit, queryFn: () => api.get<{ items: AuditEntry[] }>('/audit?limit=50') });
  return (
    <Card title="Audit log (latest 50)">
      {q.isPending ? <Loading /> : q.isError ? <Alert kind="error">{errorMessage(q.error)}</Alert> : (
        <Table head={['When', 'Action', 'Target', 'IP', 'Details']}>
          {q.data.items.map((a) => (
            <tr key={a.id}>
              <Td className="whitespace-nowrap">{dateTime(a.at)}</Td>
              <Td className="font-mono text-xs">{a.action}</Td>
              <Td className="text-xs">{a.targetType ? `${a.targetType} #${a.targetId}` : '—'}</Td>
              <Td className="font-mono text-xs">{a.ip ?? '—'}</Td>
              <Td className="max-w-xs truncate font-mono text-xs text-slate-500" >{a.details ? JSON.stringify(a.details) : ''}</Td>
            </tr>
          ))}
        </Table>
      )}
    </Card>
  );
}

export function SettingsPage() {
  const health = useQuery({ queryKey: ['health'], queryFn: () => api.get<{ version: string }>('/health') });
  return (
    <>
      <PageHeader title="Settings" subtitle={health.data ? `GitVault ${health.data.version}` : undefined} />
      <div className="space-y-4">
        <RetentionCard />
        <div className="grid gap-4 lg:grid-cols-2"><PasswordCard /><BackupCard /></div>
        <AuditCard />
      </div>
    </>
  );
}
