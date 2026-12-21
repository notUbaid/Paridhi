import { useEffect, useState } from 'react';
import { ExternalLink, FileCheck, ShieldAlert } from 'lucide-react';
import type { Dossier } from '@shared/types';
import { api, errorMessage } from '../api';
import { formatDateTime } from '../format';
import { Badge } from '../ui/Badge';
import { Card } from '../ui/Card';
import { Wordmark } from '../ui/Wordmark';

interface ShareResponse {
  share: { label: string; expiresAt: string; viewCount: number };
  summary: { propertyName: string; surveyNumber: string; village: string; district: string; state: string };
  dossier: Dossier;
}

export default function SharePage({ token }: { token: string }) {
  const [data, setData] = useState<ShareResponse | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    api
      .getPublicShare(token)
      .then((res) => {
        if (active) setData(res);
      })
      .catch((error) => {
        if (active) setErr(errorMessage(error));
      });
    return () => {
      active = false;
    };
  }, [token]);

  return (
    <div className="min-h-screen bg-paper px-4 py-10">
      <div className="max-w-2xl mx-auto space-y-6">
        <div className="flex items-center justify-between">
          <a href="/" className="inline-flex items-center">
            <Wordmark />
          </a>
          <Badge tone="neutral">Read-only share</Badge>
        </div>

        {err ? (
          <Card title="Link unavailable" icon={<ShieldAlert className="w-5 h-5 text-bad" />}>
            <p className="text-sm text-muted">{err}</p>
          </Card>
        ) : !data ? (
          <Card title="Loading shared dossier…">
            <p className="text-sm text-muted">Checking expiry and signing receipt…</p>
          </Card>
        ) : (
          <Card
            title={data.summary.propertyName}
            description={`${data.summary.village}, ${data.summary.district}, ${data.summary.state} · Sy. No. ${data.summary.surveyNumber}`}
            icon={<FileCheck className="w-5 h-5 text-ok" />}
            action={<Badge tone="ok">Ed25519 signed</Badge>}
          >
            <div className="space-y-4 text-sm">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 rounded-xl border border-line bg-surface-soft p-3 text-xs">
                <div>
                  <div className="eyebrow">Share label</div>
                  <div className="text-ink mt-0.5">{data.share.label}</div>
                </div>
                <div>
                  <div className="eyebrow">Expires</div>
                  <div className="text-ink mt-0.5 font-mono">{formatDateTime(data.share.expiresAt)}</div>
                </div>
                <div>
                  <div className="eyebrow">Dossier ID</div>
                  <div className="text-ink mt-0.5 font-mono truncate">{data.dossier.id}</div>
                </div>
                <div>
                  <div className="eyebrow">SHA-256 Merkle root</div>
                  <div className="text-ink mt-0.5 font-mono truncate">{data.dossier.evidenceMerkleRoot}</div>
                </div>
              </div>

              <div className="flex flex-wrap gap-2">
                <a
                  href="/verify"
                  onClick={() => void navigator.clipboard?.writeText(JSON.stringify(data.dossier))}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-line-strong bg-surface px-3 py-2 text-xs font-medium text-ink hover:border-ink"
                >
                  <ExternalLink className="w-3.5 h-3.5" /> Copy JSON & open independent verifier
                </a>
              </div>

              <details className="rounded-xl border border-line p-3">
                <summary className="cursor-pointer text-xs font-medium text-ink-soft">Inspect signed dossier JSON</summary>
                <pre className="mt-2 max-h-80 overflow-auto text-[11px] font-mono text-ink-soft whitespace-pre-wrap break-all">
                  {JSON.stringify(data.dossier, null, 2)}
                </pre>
              </details>
            </div>
          </Card>
        )}
      </div>
    </div>
  );
}
