import { useState, type FormEvent } from 'react';
import { errorMessage } from '../api';
import { Button } from '../ui/Button';
import { FormError, TextField } from '../ui/forms';
import { TerrainLines } from '../ui/TerrainLines';
import { Wordmark } from '../ui/Wordmark';
import { adminApi } from './adminApi';

/** Signing in to the panel, or choosing its login the first time. */
export function AdminSignIn({ door, creating, ended, onSignedIn }: { door: string; creating: boolean; ended: boolean; onSignedIn: () => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (creating && password !== again) return setError('The two passwords are not the same.');
    setBusy(true);
    setError(null);
    try {
      await (creating ? adminApi.createLogin(door, username.trim(), password) : adminApi.signIn(door, username.trim(), password));
      onSignedIn();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <div className="relative min-h-screen bg-mustard flex items-center justify-center p-4 sm:p-6 overflow-hidden">
      <TerrainLines className="absolute inset-0 w-full h-full" />
      <main className="relative w-full max-w-md rounded-card border-2 border-ink bg-surface shadow-print p-6 sm:p-9 enter">
        <Wordmark />
        <h1 className="font-display font-bold text-title text-ink mt-8">{creating ? 'Choose your login' : 'Admin panel'}</h1>
        <p className="text-muted mt-1.5">
          {creating
            ? 'This is the first time the panel is opened. The login you choose here is the only one, so keep it somewhere safe.'
            : ended
              ? 'You were signed out. Sign in to carry on.'
              : 'Sign in to run the website and every plot.'}
        </p>
        <form onSubmit={(event) => void submit(event)} className="mt-6 space-y-4">
          <TextField label="Username" required autoFocus autoComplete="username" autoCapitalize="none" spellCheck={false} maxLength={80} value={username} onChange={(e) => setUsername(e.target.value)} />
          <TextField
            label="Password"
            type="password"
            required
            minLength={creating ? 12 : undefined}
            maxLength={200}
            autoComplete={creating ? 'new-password' : 'current-password'}
            hint={creating ? 'At least 12 characters, without the site’s name. Four unrelated words work well.' : undefined}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          {creating && <TextField label="Password again" type="password" required maxLength={200} autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} />}
          <FormError message={error} />
          <Button type="submit" variant="brand" size="lg" className="w-full" disabled={busy}>
            {busy ? 'One moment…' : creating ? 'Create login' : 'Sign in'}
          </Button>
        </form>
      </main>
    </div>
  );
}
