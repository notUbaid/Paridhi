import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import type { AdminOverview } from '@shared/admin';
import { getPropertyAlerts, getPropertyStatus, type PropertyStatus } from '@shared/domain';
import type { PropertyRecord } from '@shared/types';

export interface Question {
  title: string;
  message: ReactNode;
  /** What the button does, in words: "Archive plot". */
  action: string;
  danger?: boolean;
}

export interface Admin {
  overview: AdminOverview;
  now: Date;
  reload: () => Promise<void>;
  /** Shows a plot's new details straight away, without loading everything again. */
  putPlot: (property: PropertyRecord) => void;
  /** Does something, says how it went, and brings the numbers up to date. True when it worked. */
  run: (action: () => Promise<unknown>, done?: string) => Promise<boolean>;
  ask: (question: Question) => Promise<boolean>;
}

export const AdminContext = createContext<Admin | null>(null);

export function useAdmin(): Admin {
  const admin = useContext(AdminContext);
  if (!admin) throw new Error('useAdmin is only for screens inside the admin panel');
  return admin;
}

/** The screen in the address, after the #: ["plots", "<id>", "visits"]. */
export function useRoute(): string[] {
  const read = () => window.location.hash.slice(1).split('/').filter(Boolean).map(decodeURIComponent);
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const onChange = () => {
      setRoute(read());
      window.scrollTo({ top: 0, behavior: 'instant' });
    };
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
}

export const plotLink = (id: string, tab?: string) => `#plots/${encodeURIComponent(id)}${tab ? `/${tab}` : ''}`;

/** What needs doing on a plot: its own alerts, camera alerts, and what the owner has asked for. */
export function plotTasks(property: PropertyRecord, cameraAlerts: number, now: Date): { serious: boolean; text: string; tab: string }[] {
  const tab = { REGISTRY: 'record', CAMERA: 'cameras', INSPECTION: 'visits', LEGAL: 'legal' } as const;
  const tasks = getPropertyAlerts(property, now).map((alert) => ({ serious: alert.level === 'ACTION', text: alert.message, tab: tab[alert.area] as string }));
  if (cameraAlerts > 0) tasks.unshift({ serious: true, text: `${cameraAlerts} camera alert${cameraAlerts === 1 ? '' : 's'} to look at`, tab: 'cameras' });
  if (property.inspection.onDemandRequest) tasks.push({ serious: false, text: 'The owner asked for an extra visit', tab: 'visits' });
  if (property.legal.renewalRequestedAt) tasks.push({ serious: false, text: `The owner asked for a caveat${property.legal.caveat ? ' renewal' : ''}`, tab: 'legal' });
  return tasks;
}

export function plotStatus(property: PropertyRecord, cameraAlerts: number, now: Date): PropertyStatus {
  const status = getPropertyStatus(getPropertyAlerts(property, now));
  return cameraAlerts > 0 && status === 'ALL_CLEAR' ? 'ATTENTION_NEEDED' : status;
}
