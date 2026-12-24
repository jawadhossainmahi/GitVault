import { useMutation, useQueryClient } from '@tanstack/react-query';
import { NavLink, Outlet } from 'react-router';
import { api } from '../lib/api';
import { relativeTime } from '../lib/format';
import { keys, useAuthStatus, useDashboard } from '../lib/queries';
import { cn } from './ui';

const NAV = [
  { to: '/', label: 'Dashboard', end: true },
  { to: '/jobs', label: 'Jobs' },
  { to: '/runs', label: 'Run history' },
  { to: '/credentials', label: 'Credentials' },
  { to: '/settings', label: 'Settings' },
];

export function Layout() {
  const auth = useAuthStatus();
  const dash = useDashboard();
  const qc = useQueryClient();
  const logout = useMutation({
    mutationFn: () => api.post('/auth/logout'),
    // Stop polling first and switch to the login screen, then drop cached data:
    // otherwise an in-flight poll gets a 401 and shows "session expired".
    onSettled: async () => {
      await qc.cancelQueries();
      qc.setQueryData(keys.auth, { setupComplete: true, authenticated: false, username: null });
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== keys.auth[0] });
    },
  });
  const worker = dash.data?.worker;

  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-10 border-b border-slate-200 bg-white/90 backdrop-blur dark:border-slate-800 dark:bg-slate-950/90">
        <div className="mx-auto flex h-14 max-w-6xl items-center gap-6 px-4">
          <NavLink to="/" className="flex items-center gap-2 font-semibold">
            <img src="/favicon.svg" alt="" className="h-6 w-6" /> GitVault
          </NavLink>
          <nav className="flex flex-1 gap-1 overflow-x-auto">
            {NAV.map((n) => (
              <NavLink
                key={n.to}
                to={n.to}
                end={n.end ?? false}
                className={({ isActive }) => cn('whitespace-nowrap rounded-md px-3 py-1.5 text-sm', isActive ? 'bg-slate-100 font-medium dark:bg-slate-800' : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white')}
              >
                {n.label}
              </NavLink>
            ))}
          </nav>
          <div className="flex items-center gap-3 text-sm">
            {worker && (
              <span className="hidden items-center gap-1.5 text-xs text-slate-500 sm:flex" title={worker.lastBeatAt ? `Last heartbeat ${relativeTime(worker.lastBeatAt)}` : 'No heartbeat yet'}>
                <span className={cn('h-2 w-2 rounded-full', worker.healthy ? 'bg-emerald-500' : 'bg-red-500')} />
                Worker {worker.healthy ? 'online' : 'offline'}
              </span>
            )}
            <span className="hidden text-slate-500 md:inline">{auth.data?.username}</span>
            <button type="button" onClick={() => logout.mutate()} className="rounded-md px-2 py-1 text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800">Log out</button>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-6xl px-4 py-8">
        <Outlet />
      </main>
    </div>
  );
}
