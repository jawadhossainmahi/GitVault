import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { Navigate, Route, Routes, useLocation, useNavigate } from 'react-router';
import { Layout } from './components/Layout';
import { Alert, Loading } from './components/ui';
import { errorMessage, onUnauthorized } from './lib/api';
import { keys, useAuthStatus } from './lib/queries';
import { CredentialsPage } from './pages/Credentials';
import { DashboardPage } from './pages/Dashboard';
import { JobDetailPage } from './pages/JobDetail';
import { JobsPage } from './pages/Jobs';
import { JobWizardPage } from './pages/JobWizard';
import { LoginPage, SetupPage } from './pages/Auth';
import { RunDetailPage } from './pages/RunDetail';
import { RunsPage } from './pages/Runs';
import { SettingsPage } from './pages/Settings';

export function App() {
  const status = useAuthStatus();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();

  // A 401 anywhere means the session expired: drop cached data and go to login.
  useEffect(() => onUnauthorized(() => {
    qc.clear();
    void qc.invalidateQueries({ queryKey: keys.auth });
    navigate('/login', { replace: true, state: { from: location.pathname, expired: true } });
  }), [qc, navigate, location.pathname]);

  if (status.isPending) return <div className="mx-auto max-w-md p-8"><Loading /></div>;
  if (status.isError) return <div className="mx-auto max-w-md p-8"><Alert kind="error" title="GitVault is not reachable">{errorMessage(status.error)}</Alert></div>;

  const { setupComplete, authenticated } = status.data;
  if (!setupComplete) {
    return <Routes><Route path="/setup" element={<SetupPage />} /><Route path="*" element={<Navigate to="/setup" replace />} /></Routes>;
  }
  if (!authenticated) {
    return <Routes><Route path="/login" element={<LoginPage />} /><Route path="*" element={<Navigate to="/login" replace state={{ from: location.pathname }} />} /></Routes>;
  }
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<DashboardPage />} />
        <Route path="jobs" element={<JobsPage />} />
        <Route path="jobs/new" element={<JobWizardPage />} />
        <Route path="jobs/:id" element={<JobDetailPage />} />
        <Route path="runs" element={<RunsPage />} />
        <Route path="runs/:id" element={<RunDetailPage />} />
        <Route path="credentials" element={<CredentialsPage />} />
        <Route path="settings" element={<SettingsPage />} />
        <Route path="setup" element={<Navigate to="/" replace />} />
        <Route path="login" element={<Navigate to="/" replace />} />
        <Route path="*" element={<div className="py-10 text-center text-slate-500">Page not found.</div>} />
      </Route>
    </Routes>
  );
}
