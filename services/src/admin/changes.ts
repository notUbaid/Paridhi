/** The record of changes, in words. Each rule: method, address (:x is an id), what it means. */
const RULES: [string, string, string | ((body: Record<string, unknown>) => string)][] = [
  ['PUT', '/login', 'Changed the admin login'],
  ['PUT', '/site', 'Changed the website'],
  ['POST', '/site/restore', 'Put back an earlier version of the website'],
  ['PUT', '/plots/:plot', 'Edited a plot’s details'],
  ['POST', '/plots/:plot/archive', 'Archived a plot'],
  ['POST', '/plots/:plot/restore', 'Brought back an archived plot'],
  ['DELETE', '/plots/:plot', 'Deleted a plot for good'],
  ['POST', '/plots/:plot/notes', 'Added an update to a plot’s timeline'],
  ['POST', '/plots/:plot/clear', (body) => CLEARED[String(body.what)] ?? 'Cleared a marker on a plot'],
  ['DELETE', '/requests/:id', 'Deleted a plot request'],
  ['POST', '/messages/:id/cancel', 'Stopped a message'],
  ['PUT', '/cameras/:camera', 'Edited a camera'],
  ['PUT', '/cameras/:camera/link', 'Set a camera’s address'],
  ['DELETE', '/cameras/:camera/link', 'Removed a camera’s address'],
  ['PUT', '/as-owner/properties/:plot/notification-preferences', 'Changed how an owner is notified'],

  ['POST', '/staff/properties', 'Added a plot'],
  ['POST', '/staff/properties/:plot/assignments', 'Changed who looks after a plot'],
  ['POST', '/staff/properties/:plot/inspection-visits', 'Recorded an inspection'],
  ['POST', '/staff/properties/:plot/registry-checks', 'Recorded a land record check'],
  ['POST', '/staff/properties/:plot/flagged-mutations', 'Flagged an application on a land record'],
  ['POST', '/staff/properties/:plot/flagged-mutations/:id/resolve', 'Closed a flagged application'],
  ['POST', '/staff/properties/:plot/caveats', 'Recorded a caveat'],
  ['POST', '/staff/properties/:plot/cameras', 'Added a camera'],
  ['POST', '/staff/properties/:plot/authorized-windows', 'Set a time when activity is expected'],
  ['PATCH', '/staff/plot-requests/:id', 'Updated a plot request'],
  ['POST', '/staff/team', (body) => `Saved a team member: ${String(body.displayName ?? '').slice(0, 100)}`],
  ['DELETE', '/staff/team/:id', 'Removed a team member'],
  ['PATCH', '/staff/cameras/:camera', 'Changed a camera’s settings'],
  ['POST', '/staff/cameras/:camera/credentials/rotate', 'Made a new camera key'],
  ['DELETE', '/staff/cameras/:camera/credentials/:id', 'Turned off a camera key'],
  ['PUT', '/staff/cameras/:camera/zones', 'Changed a camera’s areas'],
  ['POST', '/staff/cameras/:camera/baselines', 'Set a camera’s comparison picture'],
  ['POST', '/staff/incidents/:id/review', 'Reviewed an alert'],
  ['POST', '/staff/incidents/:id/resolve', 'Closed an alert'],
  ['POST', '/staff/ops/dlq/:kind/:id/retry', 'Retried a failed job'],

  ['POST', '/owner/properties/:plot/inspection-requests', 'Asked for an extra visit'],
  ['POST', '/owner/properties/:plot/caveat-renewals', 'Asked the advocate for a caveat'],
  ['POST', '/owner/properties/:plot/members', 'Gave someone access to a plot'],
  ['DELETE', '/owner/properties/:plot/members/:id', 'Removed someone’s access to a plot'],
  ['POST', '/owner/properties/:plot/shares', 'Made a share link'],
  ['DELETE', '/owner/properties/:plot/shares/:id', 'Turned off a share link'],
  ['POST', '/owner/properties/:plot/documents', 'Added a document'],
  ['DELETE', '/owner/properties/:plot/documents/:id', 'Deleted a document']
];

const CLEARED: Record<string, string> = {
  caveat: 'Removed a caveat record',
  'visit-request': 'Cleared an extra visit request',
  'renewal-request': 'Cleared a caveat request',
  'camera-change': 'Cleared a camera change marker'
};

const COMPILED = RULES.map(([method, path, words]) => ({
  method,
  words,
  pattern: new RegExp(`^${path.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`)
}));

/** Null for requests that don't change anything worth recording, such as uploading a photo before its visit. */
export function describeChange(method: string, path: string, body: unknown): { action: string; plotId?: string; cameraId?: string } | null {
  for (const rule of COMPILED) {
    if (rule.method !== method) continue;
    const match = rule.pattern.exec(path);
    if (!match) continue;
    const decode = (text?: string) => (text === undefined ? undefined : decodeURIComponent(text));
    return {
      action: typeof rule.words === 'string' ? rule.words : rule.words((body ?? {}) as Record<string, unknown>),
      plotId: decode(match.groups?.plot),
      cameraId: decode(match.groups?.camera)
    };
  }
  return null;
}
