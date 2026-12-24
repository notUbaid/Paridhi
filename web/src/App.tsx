import { Suspense, lazy } from 'react';
import { StatusScreen } from './components/StatusScreen';
import { Landing } from './landing/Landing';
import { NotFound } from './pages/NotFound';
import { usePath } from './router';

// The landing page loads on its own; each app loads only when someone opens it.
const DemoPage = lazy(() => import('./pages/DemoPage'));
const AccountPage = lazy(() => import('./pages/AccountPage'));
const StaffPage = lazy(() => import('./pages/StaffPage'));
const VerifyPage = lazy(() => import('./pages/VerifyPage'));
const SharePage = lazy(() => import('./pages/SharePage'));
const PreviewPage = lazy(() => import('./pages/PreviewPage'));
const AdminPage = lazy(() => import('./pages/AdminPage'));

/** An address that could be the admin panel's. The server decides; anything else is a missing page. */
const MAYBE_ADMIN = /^\/([a-z0-9][a-z0-9-]{11,63})$/;

/** "/": the website. "/demo": sample plots. "/verify": evidence verifier. "/share/:token": shared dossier. "/app": owner accounts. "/staff": staff console. "/preview": the website inside the admin panel. */
export default function App() {
  const path = usePath().replace(/\/+$/, '') || '/';
  const door = MAYBE_ADMIN.exec(path)?.[1];

  let page;
  if (path === '/') page = <Landing />;
  else if (path === '/demo') page = <DemoPage />;
  else if (path === '/verify') page = <VerifyPage />;
  else if (path.startsWith('/share/')) page = <SharePage token={decodeURIComponent(path.slice('/share/'.length))} />;
  else if (path === '/app') page = <AccountPage />;
  else if (path === '/staff') page = <StaffPage />;
  else if (path === '/preview') page = <PreviewPage />;
  else if (door) page = <AdminPage door={door} />;
  else page = <NotFound />;

  return <Suspense fallback={<StatusScreen message="Loading…" />}>{page}</Suspense>;
}
