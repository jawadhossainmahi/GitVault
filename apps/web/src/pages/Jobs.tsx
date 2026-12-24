import { useState } from 'react';
import { Link } from 'react-router';
import { JobTable } from '../components/JobTable';
import { Alert, Button, Card, Empty, Loading, PageHeader } from '../components/ui';
import { errorMessage } from '../lib/api';
import { useJobs } from '../lib/queries';

export function JobsPage() {
  const [archived, setArchived] = useState(false);
  const q = useJobs(archived);
  return (
    <>
      <PageHeader title="Backup jobs" actions={<Link to="/jobs/new"><Button>New backup job</Button></Link>} />
      <Card
        title={archived ? 'All jobs (including archived)' : 'Active jobs'}
        actions={
          <label className="flex items-center gap-2 text-sm text-slate-600 dark:text-slate-400">
            <input type="checkbox" checked={archived} onChange={(e) => setArchived(e.target.checked)} /> Show archived
          </label>
        }
      >
        {q.isPending ? <Loading /> : q.isError ? <Alert kind="error">{errorMessage(q.error)}</Alert>
          : q.data.length === 0 ? <Empty title="No jobs" /> : <JobTable jobs={q.data} />}
      </Card>
    </>
  );
}
