import { createOwnerApi } from '../api';
import { StatusScreen } from '../components/StatusScreen';
import OwnerView from '../owner/OwnerView';
import { OwnerApiContext } from '../owner/ownerApi';
import { useSite } from '../useSite';

const demoApi = createOwnerApi('/demo');

/** The sample plots, open to everyone unless they are switched off in the admin panel. */
export default function DemoPage() {
  const current = useSite();
  if (!current) return <StatusScreen message="Loading…" />;
  if (!current.site.switches.demo) {
    return (
      <StatusScreen
        title="The demo is closed just now"
        message="Book a free plot check and we'll show you around ourselves."
        action={{ label: 'Go to the home page', onClick: () => window.location.assign('/') }}
      />
    );
  }
  return (
    <OwnerApiContext.Provider value={demoApi}>
      <OwnerView account={null} />
    </OwnerApiContext.Provider>
  );
}
