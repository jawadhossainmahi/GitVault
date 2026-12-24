import { Link } from 'react-router';
import { JobTable } from '../components/JobTable';
import { Alert, Button, Card, Empty, Loading, PageHeader, cn } from '../components/ui';
import { errorMessage } from '../lib/api';
import { useDashboard } from '../lib/queries';

function Stat({ label, value, tone }: { label: string; value: number; tone?: 'red' | 'amber' | 'blue' }) {
  return (
    <div className="rounded-lg border border-slate-200 bg-white px-4 py-3 dark:border-slate-800 dark:bg-slate-900">
      <div className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</div>
      <div className={cn('mt-1 text-2xl font-semibold tabular-nums', value > 0 && tone === 'red' && 'text-red-600', value > 0 && tone === 'amber' && 'text-amber-600', value > 0 && tone === 'blue' && 'text-sky-600')}>{value}</div>
    </div>
  );
}

export function DashboardPage() {
  const q = useDashboard();
  if (q.isPending) return <Loading />;
  if (q.isError) return <Alert kind="error" title="Could not load the dashboard">{errorMessage(q.error)}</Alert>;
  const d = q.data;

  return (
    <>
      <PageHeader title="Dashboard" subtitle="Are my backups safe right now?" actions={<Link to="/jobs/new"><Button>New backup job</Button></Link>} />
      <div className="space-y-3">
        {d.banners.map((b, i) => (
          <Alert key={i} kind={b.kind === 'CREDENTIAL_EXPIRING' || b.kind === 'DISK_LOW' ? 'warn' : 'error'}>
            {b.message} {b.link && <Link to={b.link} className="font-medium underline">View</Link>}
          </Alert>
        ))}
      </div>
      <div className="my-6 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Stat label="Jobs" value={d.counts.jobs} />
        <Stat label="Healthy" value={d.counts.healthy} />
        <Stat label="Need attention" value={d.counts.needsAttention} tone="red" />
        <Stat label="Failing" value={d.counts.failing} tone="red" />
        <Stat label="Stale" value={d.counts.stale} tone="amber" />
        <Stat label="Running" value={d.counts.running} tone="blue" />
      </div>
      <Card title="Backup jobs">
        {d.jobs.length === 0 ? (
          <Empty title="No backup jobs yet">
            <p>Add a GitHub token under <Link to="/credentials" className="underline">Credentials</Link>, then create your first job.</p>
            <Link to="/jobs/new" className="mt-4 inline-block"><Button>Create a backup job</Button></Link>
          </Empty>
        ) : (
          <JobTable jobs={d.jobs} />
        )}
      </Card>
    </>
  );
}
