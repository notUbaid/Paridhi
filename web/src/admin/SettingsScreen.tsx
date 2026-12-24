import { useEffect, useState, type FormEvent } from 'react';
import type { AdminChange } from '@shared/admin';
import { errorMessage } from '../api';
import { formatDateTime } from '../format';
import { OpsHealthModal } from '../staff/OpsHealthModal';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { FormError, TextField } from '../ui/forms';
import { adminApi } from './adminApi';
import { useAdmin } from './context';
import { PageHeader } from './parts';

/** The panel's login, what the server is connected to, and everything that was changed. */
export default function SettingsScreen() {
  const { overview } = useAdmin();
  const [health, setHealth] = useState(false);
  return (
    <div className="max-w-5xl space-y-6">
      <PageHeader title="Settings" />
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
        <LoginCard key={overview.username} username={overview.username} />
        <Card
          title="Connected services"
          description="These are set where the server runs, not here, so their keys stay private."
          bodyClassName="divide-y divide-line"
          action={
            <Button size="sm" onClick={() => setHealth(true)}>
              System health
            </Button>
          }
        >
          {overview.services.map((service) => (
            <div key={service.id} className="flex items-start justify-between gap-4 px-5 py-3">
              <div className="min-w-0 text-sm">
                <div className="font-medium text-ink">{service.name}</div>
                <div className="text-muted">{service.detail}</div>
              </div>
              <Badge tone={service.on ? 'ok' : 'neutral'}>{service.on ? 'On' : 'Off'}</Badge>
            </div>
          ))}
        </Card>
      </div>
      <Changes />
      {health && <OpsHealthModal onClose={() => setHealth(false)} />}
    </div>
  );
}

function LoginCard({ username }: { username: string }) {
  const { run } = useAdmin();
  const [form, setForm] = useState({ current: '', username, password: '', again: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (key: keyof typeof form) => (event: { target: { value: string } }) => setForm((current) => ({ ...current, [key]: event.target.value }));

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (form.password !== form.again) return setError('The two new passwords are not the same.');
    setBusy(true);
    setError(null);
    try {
      await adminApi.changeLogin(form.current, form.username.trim(), form.password);
      setForm((current) => ({ ...current, current: '', password: '', again: '' }));
      void run(() => Promise.resolve(), 'Login changed. Other devices are signed out.');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card title="Your login">
      <form onSubmit={(event) => void save(event)} className="space-y-4">
        <TextField label="Current password" type="password" required maxLength={200} autoComplete="current-password" value={form.current} onChange={set('current')} />
        <TextField label="Username" required maxLength={80} autoComplete="username" autoCapitalize="none" spellCheck={false} value={form.username} onChange={set('username')} />
        <TextField
          label="New password"
          type="password"
          required
          minLength={12}
          maxLength={200}
          autoComplete="new-password"
          hint="At least 12 characters, without the site’s name. Four unrelated words work well."
          value={form.password}
          onChange={set('password')}
        />
        <TextField label="New password again" type="password" required maxLength={200} autoComplete="new-password" value={form.again} onChange={set('again')} />
        <FormError message={error} />
        <Button type="submit" variant="primary" disabled={busy}>
          {busy ? 'Saving…' : 'Change login'}
        </Button>
      </form>
    </Card>
  );
}

function Changes() {
  const { overview } = useAdmin();
  const [changes, setChanges] = useState<AdminChange[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const newest = overview.changes[0]?.id;

  useEffect(() => {
    let active = true;
    adminApi
      .changes()
      .then((list) => active && setChanges(list))
      .catch((err) => active && setError(errorMessage(err)));
    return () => {
      active = false;
    };
  }, [newest]);

  return (
    <Card title="What was changed" description="Every change made in this panel, newest first." bodyClassName="divide-y divide-line">
      <FormError message={error} />
      {changes?.length === 0 && <p className="p-5 text-sm text-muted">Nothing yet.</p>}
      {changes?.slice(0, all ? undefined : 15).map((change) => (
        <div key={change.id} className="flex flex-wrap items-baseline justify-between gap-x-4 px-5 py-3 text-sm">
          <span className="min-w-0">
            <span className="text-ink">{change.action}</span>
            {change.target && <span className="text-muted"> · {change.target}</span>}
          </span>
          <span className="text-small text-muted">
            {change.who}, {formatDateTime(change.at)}
          </span>
        </div>
      ))}
      {!all && changes && changes.length > 15 && (
        <div className="px-5 py-3">
          <Button size="sm" onClick={() => setAll(true)}>
            Show all {changes.length}
          </Button>
        </div>
      )}
    </Card>
  );
}
