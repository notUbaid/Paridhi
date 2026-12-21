/**
 * Pure notification routing planner: decides which channels fire, priority, dedupe key,
 * quiet-hours suppression/deferral (in owner's IANA time zone), and anti-storm burst caps.
 */
import type {
  CameraIncident,
  NotificationChannel,
  NotificationPreference
} from '../../../shared/camera.js';
import { isWithinQuietHours, nextQuietWindowEnd } from '../../../shared/domain.js';

export interface PlannedNotification {
  incidentId: string;
  propertyId: string;
  recipientUserId: string | null;
  recipientAddress: string;
  channel: NotificationChannel;
  templateKey: string;
  payload: Record<string, unknown>;
  dedupeKey: string;
  priority: number;
  deferUntil?: string;
}

export interface RoutingInput {
  incident: CameraIncident;
  stage: 'opened' | 'confirmed' | 'escalated' | 'resolved';
  propertyName: string;
  ownerUserId: string | null;
  ownerEmail: string;
  ownerTimeZone: string;
  preference: NotificationPreference | null;
  opsAlertEmail?: string | null;
  opsWebhookUrl?: string | null;
  deepLinkUrl: string;
  signedThumbnailUrl?: string | null;
  recentOwnerAlertsLastHour: number;
  now: Date;
}

export const MAX_OWNER_ALERTS_PER_HOUR = 3;

function priorityFor(severity: CameraIncident['severity']): number {
  switch (severity) {
    case 'CRITICAL':
      return 5;
    case 'HIGH':
      return 15;
    case 'MEDIUM':
      return 40;
    case 'LOW':
      return 70;
  }
}

export function planNotificationsForIncident(input: RoutingInput): PlannedNotification[] {
  const { incident, stage, propertyName, ownerEmail, ownerUserId, ownerTimeZone, preference, now } = input;
  const out: PlannedNotification[] = [];
  const prio = priorityFor(incident.severity);
  const templateBase =
    stage === 'resolved'
      ? 'paridhi_incident_resolved'
      : incident.severity === 'CRITICAL'
        ? 'paridhi_critical_alert'
        : 'paridhi_plot_alert';

  const basePayload: Record<string, unknown> = {
    subject: `[Paridhi · ${incident.severity}] ${propertyName}: ${incident.title}`,
    propertyName,
    incidentId: incident.id,
    incidentType: incident.incidentType,
    severity: incident.severity,
    status: incident.status,
    summary: incident.summary,
    deepLinkUrl: input.deepLinkUrl,
    ...(input.signedThumbnailUrl ? { thumbnailUrl: input.signedThumbnailUrl } : {}),
    templateParams: [propertyName, incident.title, incident.summary.slice(0, 140), input.deepLinkUrl],
    quickReplies:
      stage === 'resolved'
        ? []
        : [
            { index: 0, payload: `AUTH:${incident.id}` },
            { index: 1, payload: `NOTME:${incident.id}` }
          ],
    variables: { plot: propertyName, issue: incident.title.slice(0, 60), link: input.deepLinkUrl }
  };

  // Ops always receives MEDIUM/HIGH/CRITICAL alerts immediately regardless of owner quiet hours.
  if (stage !== 'resolved' && incident.severity !== 'LOW') {
    if (input.opsAlertEmail) {
      out.push({
        incidentId: incident.id,
        propertyId: incident.propertyId,
        recipientUserId: null,
        recipientAddress: input.opsAlertEmail,
        channel: 'email',
        templateKey: `${templateBase}_ops`,
        payload: { ...basePayload, subject: `[OPS ${incident.severity}] ${propertyName}: ${incident.title}` },
        dedupeKey: `${incident.id}:ops:email:${stage}`,
        priority: Math.max(1, prio - 5)
      });
    }
    if (input.opsWebhookUrl) {
      out.push({
        incidentId: incident.id,
        propertyId: incident.propertyId,
        recipientUserId: null,
        recipientAddress: input.opsWebhookUrl,
        channel: 'ops_webhook',
        templateKey: 'ops_incident_event',
        payload: basePayload,
        dedupeKey: `${incident.id}:ops:webhook:${stage}`,
        priority: Math.max(1, prio - 5)
      });
    }
  }

  // Anti-storm cap for owner-facing alerts (CRITICAL upgrades always punch through).
  const capped = input.recentOwnerAlertsLastHour >= MAX_OWNER_ALERTS_PER_HOUR && incident.severity !== 'CRITICAL';
  if (capped || incident.severity === 'LOW') return out;

  const emailEnabled = preference ? preference.emailEnabled : true;
  const waEnabled = !!(preference?.whatsappEnabled && preference.whatsappPhoneE164 && preference.whatsappVerifiedAt);
  const smsEnabled = !!(preference?.smsFallbackEnabled && preference.smsPhoneE164);

  const inQuietHours =
    preference !== null &&
    isWithinQuietHours(ownerTimeZone, preference.quietHoursStart, preference.quietHoursEnd, now);
  const bypassQuiet =
    incident.severity === 'CRITICAL' && (preference ? preference.bypassQuietForCritical : true);
  // Defer non-critical owner messages to the exact quiet-hours exit instant in the owner's timezone.
  const deferUntil =
    inQuietHours && !bypassQuiet
      ? nextQuietWindowEnd(ownerTimeZone, preference!.quietHoursStart, preference!.quietHoursEnd, now)
      : undefined;

  if (emailEnabled && ownerEmail) {
    out.push({
      incidentId: incident.id,
      propertyId: incident.propertyId,
      recipientUserId: ownerUserId,
      recipientAddress: ownerEmail,
      channel: 'email',
      templateKey: templateBase,
      payload: basePayload,
      dedupeKey: `${incident.id}:${ownerUserId ?? ownerEmail}:email:${stage}`,
      priority: prio,
      deferUntil
    });
  }

  if (waEnabled && (incident.severity === 'HIGH' || incident.severity === 'CRITICAL' || stage === 'confirmed')) {
    out.push({
      incidentId: incident.id,
      propertyId: incident.propertyId,
      recipientUserId: ownerUserId,
      recipientAddress: preference!.whatsappPhoneE164!,
      channel: 'whatsapp',
      templateKey: templateBase,
      payload: basePayload,
      dedupeKey: `${incident.id}:${ownerUserId ?? 'owner'}:whatsapp:${stage}`,
      priority: Math.max(1, prio - 2),
      deferUntil
    });
  }

  if (smsEnabled && incident.severity === 'CRITICAL' && stage !== 'resolved') {
    out.push({
      incidentId: incident.id,
      propertyId: incident.propertyId,
      recipientUserId: ownerUserId,
      recipientAddress: preference!.smsPhoneE164!,
      channel: 'sms',
      templateKey: templateBase,
      payload: basePayload,
      dedupeKey: `${incident.id}:${ownerUserId ?? 'owner'}:sms:${stage}`,
      priority: 1,
      deferUntil
    });
  }

  return out;
}
