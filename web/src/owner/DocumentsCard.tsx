import { useEffect, useState } from 'react';
import { Download, FolderLock, Trash2, Upload } from 'lucide-react';
import type { DocumentCategory, PropertyDocument, PropertyRecord } from '@shared/types';
import { errorMessage } from '../api';
import { formatDate } from '../format';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { FormError, SelectField, TextField } from '../ui/forms';
import { useOwnerApi } from './ownerApi';

const CATEGORY_LABELS: Record<DocumentCategory, string> = {
  sale_deed: 'Sale deed',
  encumbrance_certificate: 'Encumbrance certificate',
  land_record_extract: 'Land record extract',
  caveat_filing: 'Caveat filing',
  poa: 'Power of attorney',
  other: 'Other'
};

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** Private owner/advocate document vault backed by Postgres metadata & private object storage. */
export function DocumentsCard({ property }: { property: PropertyRecord }) {
  const ownerApi = useOwnerApi();
  const [docs, setDocs] = useState<PropertyDocument[]>([]);
  const [category, setCategory] = useState<DocumentCategory>('encumbrance_certificate');
  const [title, setTitle] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    ownerApi
      .listDocuments(property.id)
      .then((list) => {
        if (active) setDocs(list);
      })
      .catch(() => {
        // Silently degrade if vault API is unavailable.
      });
    return () => {
      active = false;
    };
  }, [ownerApi, property.id]);

  const upload = async () => {
    if (!file || !title.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const saved = await ownerApi.uploadDocument(property.id, file, category, title.trim());
      setDocs((cur) => [saved, ...cur]);
      setTitle('');
      setFile(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const download = async (doc: PropertyDocument) => {
    setError(null);
    try {
      const blob = await ownerApi.downloadDocumentBlob(property.id, doc.id);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = doc.title.replace(/[^a-zA-Z0-9._-]+/g, '_');
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const remove = async (docId: string) => {
    setBusy(true);
    setError(null);
    try {
      await ownerApi.deleteDocument(property.id, docId);
      setDocs((cur) => cur.filter((d) => d.id !== docId));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card title="Documents" description="Sale deeds, encumbrance certificates, land records and caveat copies" icon={<FolderLock className="w-5 h-5" />}>
      <div className="space-y-4 text-sm">
        <FormError message={error} />
        {ownerApi.demo ? (
          <p className="text-muted text-xs">
            In customer accounts, owners and retained advocates store PDF/image deeds, Encumbrance Certificates, and
            caveat filings privately in encrypted object storage with SHA-256 verification.
          </p>
        ) : (
          <div className="space-y-2.5 rounded-xl border border-line bg-paper/50 p-3">
            <TextField label="Title" placeholder="e.g. EC 2020-2026" value={title} onChange={(e) => setTitle(e.target.value)} />
            <SelectField label="Type" value={category} onChange={(e) => setCategory(e.target.value as DocumentCategory)}>
              {Object.entries(CATEGORY_LABELS).map(([k, label]) => (
                <option key={k} value={k}>
                  {label}
                </option>
              ))}
            </SelectField>
            <input
              type="file"
              accept="application/pdf,image/jpeg,image/png,image/webp"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
              className="block w-full text-xs text-muted file:mr-3 file:rounded-md file:border file:border-line-strong file:bg-surface file:px-2.5 file:py-1 file:text-xs file:font-medium file:text-ink"
            />
            <Button
              size="sm"
              variant="primary"
              disabled={busy || !file || !title.trim()}
              icon={<Upload className="w-3.5 h-3.5" />}
              onClick={() => void upload()}
            >
              {busy ? 'Uploading…' : 'Upload privately'}
            </Button>
          </div>
        )}

        {docs.length === 0 ? (
          !ownerApi.demo && <p className="text-xs text-muted">No documents uploaded yet.</p>
        ) : (
          <ul className="divide-y divide-line">
            {docs.map((doc) => (
              <li key={doc.id} className="py-2.5 flex items-center justify-between gap-2 text-xs">
                <div className="min-w-0">
                  <div className="font-medium text-ink truncate">{doc.title}</div>
                  <div className="text-faint font-mono truncate">
                    {CATEGORY_LABELS[doc.category]} · {formatBytes(doc.sizeBytes)} · {formatDate(doc.createdAt)} · {doc.sha256.slice(0, 10)}…
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    title="Download"
                    onClick={() => void download(doc)}
                    className="p-1.5 rounded hover:bg-sunken text-ink-soft cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                  </button>
                  {!ownerApi.demo && (
                    <button
                      type="button"
                      title="Delete document"
                      disabled={busy}
                      onClick={() => void remove(doc.id)}
                      className="p-1.5 rounded hover:bg-bad-soft text-bad cursor-pointer disabled:opacity-50"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}
