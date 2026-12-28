import { useQuery } from '@tanstack/react-query';
import type { AuthStatus, Credential, Dashboard, JobDetail, JobSummary, RunDetail, RunStats, RunSummary, Settings } from '@gitvault/contracts';
import { api } from './api';

/** Query keys in one place so mutations can invalidate precisely. */
export const keys = {
  auth: ['auth'] as const,
  dashboard: ['dashboard'] as const,
  credentials: ['credentials'] as const,
  repos: (credentialId: number) => ['repos', credentialId] as const,
  branches: (credentialId: number, githubId: number) => ['branches', credentialId, githubId] as const,
  jobs: (archived: boolean) => ['jobs', archived] as const,
  /** Keyed by the URL ref (detail pages) or the numeric id. */
  job: (id: number | string) => ['job', id] as const,
  jobStats: (id: number) => ['job', id, 'stats'] as const,
  runs: (filter: object) => ['runs', filter] as const,
  run: (id: number | string) => ['run', id] as const,
  settings: ['settings'] as const,
  audit: ['audit'] as const,
};

export const useAuthStatus = () => useQuery({ queryKey: keys.auth, queryFn: () => api.get<AuthStatus>('/auth/status'), staleTime: 60_000 });

export const useDashboard = () => useQuery({
  queryKey: keys.dashboard,
  queryFn: () => api.get<Dashboard>('/dashboard'),
  // Poll quickly only while something is running.
  refetchInterval: (q) => (q.state.data?.anyRunActive ? 1_500 : q.state.data && !q.state.data.worker.healthy ? 10_000 : 30_000),
});

export const useCredentials = () => useQuery({ queryKey: keys.credentials, queryFn: () => api.get<{ items: Credential[] }>('/credentials').then((r) => r.items) });

export const useJobs = (includeArchived = false) => useQuery({
  queryKey: keys.jobs(includeArchived),
  queryFn: () => api.get<{ items: JobSummary[] }>(`/jobs?includeArchived=${includeArchived}`).then((r) => r.items),
  // Follow a running backup's progress in the list; otherwise no polling.
  refetchInterval: (q) => (q.state.data?.some((j) => j.lastRun?.state === 'running') ? 1_500 : q.state.data?.some((j) => j.lastRun?.state === 'queued') ? 3_000 : false),
});

export const useJob = (id: number | string) => useQuery({
  queryKey: keys.job(id),
  queryFn: () => api.get<JobDetail>(`/jobs/${id}`),
  // While a backup is queued/running, refresh so branch status and health update by themselves.
  // Watched folders can start a backup at any moment (the worker checks them every minute): refresh more often.
  refetchInterval: (q) => {
    const d = q.state.data;
    if (d?.lastRun?.state === 'running') return 1_000;
    if (d?.lastRun?.state === 'queued') return 2_000;
    return d?.localSource?.watchChanges && d.enabled ? 5_000 : 30_000;
  },
});

/** Totals and the last 30 days of finished runs for one job (job page charts). */
export const useJobStats = (id: number, active = false) => useQuery({
  queryKey: keys.jobStats(id),
  queryFn: () => api.get<RunStats>(`/jobs/${id}/stats`),
  refetchInterval: active ? 3_000 : 60_000,
});

export interface RunFilter { jobId?: number; state?: string; limit?: number }
export const useRuns = (filter: RunFilter, poll = false, enabled = true) => useQuery({
  queryKey: keys.runs(filter),
  enabled,
  queryFn: () => {
    const p = new URLSearchParams();
    if (filter.jobId) p.set('jobId', String(filter.jobId));
    if (filter.state) p.set('state', filter.state);
    p.set('limit', String(filter.limit ?? 20));
    return api.get<{ items: RunSummary[]; nextBefore: number | null }>(`/runs?${p}`);
  },
  refetchInterval: (q) => (q.state.data?.items.some((r) => r.state === 'running') ? 1_500 : poll || q.state.data?.items.some((r) => r.state === 'queued') ? 3_000 : 30_000),
});

export const useRun = (id: number | string) => useQuery({
  queryKey: keys.run(id),
  queryFn: () => api.get<RunDetail>(`/runs/${id}`),
  // About once a second while running: the live progress panel follows the worker closely.
  refetchInterval: (q) => (q.state.data?.state === 'running' ? 1_000 : q.state.data?.state === 'queued' ? 2_000 : false),
});

export const useSettings = () => useQuery({ queryKey: keys.settings, queryFn: () => api.get<Settings>('/settings') });
