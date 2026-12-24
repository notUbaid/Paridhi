import type { AdminService } from '../../../shared/admin.js';

/** Which outside services this server is set up for, for the panel. Says only whether each is on, never its keys. */
export function listServices(env: NodeJS.ProcessEnv): AdminService[] {
  const has = (...names: string[]) => names.every((name) => Boolean(env[name]?.trim()));
  const service = (id: string, name: string, on: boolean, whenOn: string, whenOff: string): AdminService => ({ id, name, on, detail: on ? whenOn : whenOff });
  return [
    service('database', 'Database', has('DATABASE_URL'), 'Owners can sign in and everything is saved.', 'Owner accounts are off. The panel shows sample plots, and changes to them last until the server restarts.'),
    service('storage', 'File storage', has('R2_ENDPOINT', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'), 'Documents and camera pictures are kept.', 'Documents and camera pictures are lost when the server restarts.'),
    service('signing', 'Signing key', has('PARIDHI_SIGNING_KEY'), 'Signed records can be checked at any time.', 'Records are signed with a temporary key, so they can’t be checked after a restart.'),
    service('email', 'Email', has('RESEND_API_KEY', 'NOTIFICATION_EMAIL_FROM'), 'Alerts and reports go out by email.', 'No emails are sent. Messages wait in the list.'),
    service('whatsapp', 'WhatsApp', has('WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_ACCESS_TOKEN'), 'Urgent alerts go out on WhatsApp.', 'No WhatsApp messages are sent.'),
    service('sms', 'SMS', has('MSG91_AUTH_KEY'), 'Text messages are the backup for urgent alerts.', 'No text messages are sent.'),
    service('push', 'Browser notifications', has('VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY'), 'Owners can turn on notifications in their browser.', 'Owners can’t turn on browser notifications.'),
    service('screening', 'Picture checking', has('GEMINI_API_KEY'), 'New camera pictures are checked for changes.', 'Pictures are not checked automatically.'),
    service('ops-email', 'Alerts to your team', has('OPS_ALERT_EMAIL'), 'Your team gets an email for urgent alerts.', 'Your team is not emailed about urgent alerts.')
  ];
}
