import { useCallback, useEffect, useState } from 'react';
import { Send } from 'lucide-react';
import type { AdminMessage } from '@shared/admin';
import type { NotificationChannel, OutboxStatus } from '@shared/camera';
import { api, errorMessage } from '../api';
import { formatDateTime } from '../format';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { EmptyState } from '../ui/Card';
import { FormError } from '../ui/forms';
import type { Tone } from '../ui/tone';
import { adminApi } from './adminApi';
import { plotLink, useAdmin } from './context';
import { Filter, PageHeader } from './parts';

const CHANNEL: Record<NotificationChannel, string> = { email: 'Email', whatsapp: 'WhatsApp', sms: 'SMS', push: 'Browser', ops_webhook: 'Office' };
const STATUS: Record<OutboxStatus, { words: string; tone: Tone; group: 'waiting' | 'sent' | 'failed' }> = {
  pending: { words: 'Waiting', tone: 'neutral', group: 'waiting' },
  sending: { words: 'Sending', tone: 'neutral', group: 'waiting' },
  sent: { words: 'Sent', tone: 'ok', group: 'sent' },
  delivered: { words: 'Delivered', tone: 'ok', group: 'sent' },
  suppressed: { words: 'Stopped', tone: 'neutral', group: 'sent' },
  failed: { words: 'Trying again', tone: 'warn', group: 'waiting' },
  dlq: { words: 'Failed', tone: 'bad', group: 'failed' }
};

/** Everything the system sends to owners and staff. */
export default function MessagesScreen() {
  const { overview, run } = useAdmin();
  const [messages, setMessages] = useState<AdminMessage[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<'all' | 'waiting' | 'sent' | 'failed'>('all');

  const load = useCallback(() => adminApi.messages(), []);
  useEffect(() => {
    let active = true;
    load()
      .then((list) => active && setMessages(list))
      .catch((err) => active && setError(errorMessage(err)));
    return () => {
      active = false;
    };
  }, [load]);

  const act = (action: () => Promise<unknown>, done: string) => void run(async () => (await action(), setMessages(await load())), done);
  const count = (group: string) => messages?.filter((message) => STATUS[message.status].group === group).length;
  const shown = messages?.filter((message) => view === 'all' || STATUS[message.status].group === view);
  const off = overview.services.filter((service) => ['email', 'whatsapp', 'sms'].includes(service.id) && !service.on);

  return (
    <div className="max-w-5xl space-y-6">
      <PageHeader title="Messages" />
      {off.length > 0 && (
        <p className="rounded-xl border border-warn-line bg-warn-soft px-4 py-3 text-sm text-ink-soft">
          Not set up yet: {off.map((service) => service.name).join(', ')}. Messages that need them wait here until they are.
        </p>
      )}
      <Filter
        label="Which messages"
        value={view}
        onChange={setView}
        options={[
          { id: 'all', label: 'All', count: messages?.length },
          { id: 'waiting', label: 'Waiting', count: count('waiting') },
          { id: 'sent', label: 'Sent or stopped', count: count('sent') },
          { id: 'failed', label: 'Failed', count: count('failed') }
        ]}
      />
      <FormError message={error} />
      <div className="rounded-card border border-line bg-surface shadow-card overflow-hidden">
        {!shown && !error && <p className="p-5 text-muted">Loading…</p>}
        {shown?.length === 0 && (
          <EmptyState icon={<Send className="w-5 h-5" />} title="No messages">
            Alerts and summaries sent to owners are listed here.
          </EmptyState>
        )}
        <ul className="divide-y divide-line">
          {shown?.map((message) => {
            const status = STATUS[message.status];
            const plot = overview.plots.find((p) => p.property.id === message.propertyId)?.property;
            return (
              <li key={message.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-4">
                <div className="min-w-0 flex-1 basis-64">
                  <div className="font-medium text-ink truncate">{message.subject}</div>
                  <div className="text-small text-muted truncate">
                    {CHANNEL[message.channel]}
                    {message.to && ` to ${message.to}`}
                    {plot && (
                      <>
                        {' · '}
                        <a href={plotLink(plot.id)} className="underline underline-offset-4">
                          {plot.name}
                        </a>
                      </>
                    )}
                  </div>
                  {message.error && message.status !== 'sent' && message.status !== 'delivered' && <div className="text-small text-bad break-words">{message.error}</div>}
                </div>
                <div className="text-small text-muted">{formatDateTime(message.sentAt ?? message.createdAt)}</div>
                <Badge tone={status.tone}>{status.words}</Badge>
                {(message.status === 'pending' || message.status === 'failed') && (
                  <Button size="sm" onClick={() => act(() => adminApi.stopMessage(message.id), 'Message stopped')}>
                    Stop
                  </Button>
                )}
                {message.status === 'dlq' && (
                  <Button size="sm" onClick={() => act(() => api.staff.retryDlq('outbox', message.id), 'It will be tried again')}>
                    Try again
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
