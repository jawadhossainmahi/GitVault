import { useInfiniteQuery } from '@tanstack/react-query';
import { useState } from 'react';
import type { RunState, RunSummary } from '@gitvault/contracts';
import { RunTable } from '../components/RunTable';
import { Alert, Button, Card, Empty, Loading, PageHeader, Select } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import { RUN_STATE } from '../lib/format';

type Page = { items: RunSummary[]; nextBefore: number | null };

export function RunsPage() {
  const [state, setState] = useState('');
  const q = useInfiniteQuery({
    queryKey: ['runs-history', state],
    initialPageParam: undefined as number | undefined,
    queryFn: ({ pageParam }) => {
      const p = new URLSearchParams({ limit: '50' });
      if (state) p.set('state', state);
      if (pageParam) p.set('before', String(pageParam));
      return api.get<Page>(`/runs?${p}`);
    },
    getNextPageParam: (last) => last.nextBefore ?? undefined,
    refetchInterval: 10_000,
  });
  const runs = q.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <>
      <PageHeader title="Run history" subtitle="Every backup attempt, newest first. Each retry is its own run." />
      <Card
        actions={
          <Select value={state} onChange={(e) => setState(e.target.value)} className="h-8 w-56" aria-label="Filter by state">
            <option value="">All states</option>
            <option value="needs_attention,failed,interrupted">Problems only</option>
            {(Object.keys(RUN_STATE) as RunState[]).map((s) => <option key={s} value={s}>{RUN_STATE[s].label}</option>)}
          </Select>
        }
        title="Runs"
      >
        {q.isPending ? <Loading /> : q.isError ? <Alert kind="error">{errorMessage(q.error)}</Alert>
          : runs.length === 0 ? <Empty title="No runs yet" /> : (
            <>
              <RunTable runs={runs} />
              {q.hasNextPage && (
                <div className="mt-4 text-center">
                  <Button variant="secondary" loading={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>Load older runs</Button>
                </div>
              )}
            </>
          )}
      </Card>
    </>
  );
}
