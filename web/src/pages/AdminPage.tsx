import { useEffect, useState } from 'react';
import { ApiError, enterAdminRoutes } from '../api';
import { StatusScreen } from '../components/StatusScreen';
import AdminApp from '../admin/AdminApp';
import { AdminSignIn } from '../admin/AdminSignIn';
import { adminApi } from '../admin/adminApi';
import { NotFound } from './NotFound';

type State = 'checking' | 'missing' | 'unreachable' | 'create' | 'not-set-up' | 'sign-in' | 'ended' | 'in';

type Show = (state: State) => void;

function enter(show: Show) {
  enterAdminRoutes(() => show('ended'));
  show('in');
}

/**
 * The private admin panel. Linked from nowhere: any address that isn't the panel's gets the normal
 * "page not found", and so does everyone who guesses.
 */
export default function AdminPage({ door }: { door: string }) {
  const [state, setState] = useState<State>('checking');

  useEffect(() => {
    let active = true;
    adminApi
      .door(door)
      .then(({ signedIn, needsLogin, canCreate }) => {
        if (!active) return;
        if (signedIn) enter(setState);
        else setState(canCreate ? 'create' : needsLogin ? 'not-set-up' : 'sign-in');
      })
      .catch((error) => {
        if (active) setState(error instanceof ApiError && error.status === 0 ? 'unreachable' : 'missing');
      });
    return () => {
      active = false;
    };
  }, [door]);

  useEffect(() => {
    const robots = document.createElement('meta');
    robots.name = 'robots';
    robots.content = 'noindex, nofollow';
    document.head.appendChild(robots);
    return () => robots.remove();
  }, []);

  if (state === 'checking') return <StatusScreen message="Loading…" />;
  if (state === 'missing') return <NotFound />;
  if (state === 'unreachable') {
    return <StatusScreen title="No connection" message="Could not reach the Paridhi server." action={{ label: 'Try again', onClick: () => window.location.reload() }} />;
  }
  if (state === 'not-set-up') {
    return <StatusScreen title="No login yet" message="For safety, the first login can only be made on the computer the server is set up from. Open the panel there first." />;
  }
  if (state === 'in') return <AdminApp onSignOut={() => void adminApi.signOut().finally(() => window.location.assign('/'))} />;
  return (
    <AdminSignIn
      door={door}
      creating={state === 'create'}
      ended={state === 'ended'}
      onSignedIn={() => enter(setState)}
    />
  );
}
