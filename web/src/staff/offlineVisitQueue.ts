/**
 * IndexedDB offline draft queue for field inspectors (Track F7).
 * Allows saving inspection checklists on patchy 3G/4G and syncing cleanly once back online.
 */
export interface OfflineVisitDraft {
  propertyId: string;
  propertyName: string;
  savedAt: string;
  boundaryPegsIntact: boolean | null;
  debrisFound: boolean | null;
  neighborInquiryConducted: boolean | null;
  neighborFeedback: string;
  notes: string;
  gpsLat: number | null;
  gpsLng: number | null;
  gpsAccuracyM: number | null;
}

const DB_NAME = 'paridhi-inspector-offline';
const STORE_NAME = 'visit_drafts';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'propertyId' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Could not open offline storage'));
  });
}

export async function saveVisitDraft(draft: OfflineVisitDraft): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(draft);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Could not save offline draft'));
  });
  db.close();
}

export async function loadVisitDraft(propertyId: string): Promise<OfflineVisitDraft | null> {
  if (typeof indexedDB === 'undefined') return null;
  const db = await openDb();
  const row = await new Promise<OfflineVisitDraft | null>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).get(propertyId);
    req.onsuccess = () => resolve((req.result as OfflineVisitDraft | undefined) ?? null);
    req.onerror = () => reject(req.error ?? new Error('Could not read offline draft'));
  });
  db.close();
  return row;
}

export async function clearVisitDraft(propertyId: string): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(propertyId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Could not clear offline draft'));
  });
  db.close();
}

export async function listVisitDrafts(): Promise<OfflineVisitDraft[]> {
  if (typeof indexedDB === 'undefined') return [];
  const db = await openDb();
  const rows = await new Promise<OfflineVisitDraft[]>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).getAll();
    req.onsuccess = () => resolve((req.result as OfflineVisitDraft[] | undefined) ?? []);
    req.onerror = () => reject(req.error ?? new Error('Could not list offline drafts'));
  });
  db.close();
  return rows;
}
