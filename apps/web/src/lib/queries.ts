import { useQuery } from '@tanstack/react-query';
import type { AuthStatus, Credential, Dashboard, JobDetail, JobSummary, RunDetail, RunSummary, Settings } from '@gitvault/contracts';
import { api } from './api';

/** Query keys in one place so mutations can invalidate precisely. */
export const keys = {
  auth: ['auth'] as const,
  dashboard: ['dashboard'] as const,
  credentials: ['credentials'] as const,
  repos: (credentialId: number) => ['repos', credentialId] as const,
  branches: (credentialId: number, githubId: number) => ['branches', credentialId, githubId] as const,
  jobs: (archived: boolean) => ['jobs', archived] as const,
  job: (id: number) => ['job', id] as const,
  runs: (filter: object) => ['runs', filter] as const,
  run: (id: number) => ['run', id] as const,
  settings: ['settings'] as const,
  audit: ['audit'] as const,
};

export const useAuthStatus = () => useQuery({ queryKey: keys.auth, queryFn: () => api.get<AuthStatus>('/auth/status'), staleTime: 60_000 });

export const useDashboard = () => useQuery({
  queryKey: keys.dashboard,
  queryFn: () => api.get<Dashboard>('/dashboard'),
  // Poll quickly only while something is running.
  refetchInterval: (q) => (q.state.data?.anyRunActive ? 3_000 : q.state.data && !q.state.data.worker.healthy ? 10_000 : 30_000),
});

export const useCredentials = () => useQuery({ queryKey: keys.credentials, queryFn: () => api.get<{ items: Credential[] }>('/credentials').then((r) => r.items) });

export const useJobs = (includeArchived = false) => useQuery({
  queryKey: keys.jobs(includeArchived),
  queryFn: () => api.get<{ items: JobSummary[] }>(`/jobs?includeArchived=${includeArchived}`).then((r) => r.items),
});

export const useJob = (id: number) => useQuery({
  queryKey: keys.job(id),
  queryFn: () => api.get<JobDetail>(`/jobs/${id}`),
  // While a backup is queued/running, refresh so branch status and health update by themselves.
  refetchInterval: (q) => (q.state.data?.lastRun && (q.state.data.lastRun.state === 'queued' || q.state.data.lastRun.state === 'running') ? 2_000 : 30_000),
});

export interface RunFilter { jobId?: number; state?: string; limit?: number }
export const useRuns = (filter: RunFilter, poll = false) => useQuery({
  queryKey: keys.runs(filter),
  queryFn: () => {
    const p = new URLSearchParams();
    if (filter.jobId) p.set('jobId', String(filter.jobId));
    if (filter.state) p.set('state', filter.state);
    p.set('limit', String(filter.limit ?? 20));
    return api.get<{ items: RunSummary[]; nextBefore: number | null }>(`/runs?${p}`);
  },
  refetchInterval: (q) => (poll || q.state.data?.items.some((r) => r.state === 'queued' || r.state === 'running') ? 3_000 : 30_000),
});

export const useRun = (id: number) => useQuery({
  queryKey: keys.run(id),
  queryFn: () => api.get<RunDetail>(`/runs/${id}`),
  refetchInterval: (q) => (q.state.data && (q.state.data.state === 'queued' || q.state.data.state === 'running') ? 2_000 : false),
});

export const useSettings = () => useQuery({ queryKey: keys.settings, queryFn: () => api.get<Settings>('/settings') });
