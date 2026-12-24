import { useEffect, useState } from 'react';
import { Copy, Link2, Trash2, Users } from 'lucide-react';
import type { DossierShareLink, PropertyMember, PropertyMemberRole, PropertyRecord } from '@shared/types';
import { errorMessage } from '../api';
import { formatDate } from '../format';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { FormError, SelectField, TextField } from '../ui/forms';
import { useOwnerApi } from './ownerApi';

const ROLE_LABEL: Record<PropertyMemberRole, string> = {
  co_owner: 'Co-owner',
  family_viewer: 'Family viewer',
  poa_holder: 'POA holder'
};

export function AccessAndSharesCard({ property }: { property: PropertyRecord }) {
  const ownerApi = useOwnerApi();
  const [members, setMembers] = useState<PropertyMember[]>([]);
  const [shares, setShares] = useState<DossierShareLink[]>([]);
  const [memberEmail, setMemberEmail] = useState('');
  const [memberRole, setMemberRole] = useState<PropertyMemberRole>('family_viewer');
  const [shareLabel, setShareLabel] = useState('External advocate review');
  const [shareDays, setShareDays] = useState('7');
  const [createdUrl, setCreatedUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (ownerApi.demo) return;
    let active = true;
    Promise.all([ownerApi.listMembers(property.id), ownerApi.listShares(property.id)])
      .then(([m, s]) => {
        if (!active) return;
        setMembers(m);
        setShares(s);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [ownerApi, property.id]);

  const addMember = async () => {
    setBusy(true);
    setError(null);
    try {
      const saved = await ownerApi.addMember(property.id, memberEmail.trim(), memberRole);
      setMembers((prev) => [...prev.filter((m) => m.userId !== saved.userId), saved]);
      setMemberEmail('');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const removeMember = async (userId: string) => {
    setBusy(true);
    setError(null);
    try {
      await ownerApi.removeMember(property.id, userId);
      setMembers((prev) => prev.filter((m) => m.userId !== userId));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const createShare = async () => {
    setBusy(true);
    setError(null);
    setCreatedUrl(null);
    try {
      const res = await ownerApi.createShare(property.id, shareLabel.trim() || 'Shared dossier', Number(shareDays) || 7);
      setShares((prev) => [res.share, ...prev]);
      setCreatedUrl(res.shareUrl);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const revokeShare = async (shareId: string) => {
    setBusy(true);
    setError(null);
    try {
      await ownerApi.revokeShare(property.id, shareId);
      setShares((prev) => prev.map((s) => (s.id === shareId ? { ...s, revokedAt: new Date().toISOString() } : s)));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card
      title="Family access & share links"
      description="Let family see this plot, or send a lawyer a link that stops working after a few days."
      icon={<Users className="w-5 h-5" />}
    >
      {ownerApi.demo ? (
        <p className="text-sm text-muted">
          In customer accounts, the primary owner can grant read-only access to co-owners, family members, or a local
          POA holder, and generate revocable 7–90 day links to the signed property dossier.
        </p>
      ) : (
        <div className="space-y-5 text-sm">
          <FormError message={error} />

          <div className="space-y-2">
            <div className="eyebrow">People with access</div>
            <div className="grid grid-cols-1 sm:grid-cols-[1fr_140px_auto] gap-2 items-end">
              <TextField
                label="Account email"
                placeholder="spouse@example.com"
                value={memberEmail}
                onChange={(e) => setMemberEmail(e.target.value)}
              />
              <SelectField label="Role" value={memberRole} onChange={(e) => setMemberRole(e.target.value as PropertyMemberRole)}>
                <option value="co_owner">Co-owner</option>
                <option value="family_viewer">Family viewer</option>
                <option value="poa_holder">Power of attorney holder</option>
              </SelectField>
              <Button size="sm" variant="secondary" disabled={busy || !memberEmail.trim()} onClick={() => void addMember()}>
                Add
              </Button>
            </div>
            {members.length > 0 && (
              <ul className="divide-y divide-line border border-line rounded-lg mt-2">
                {members.map((m) => (
                  <li key={m.userId} className="px-3 py-2 flex items-center justify-between gap-2 text-xs">
                    <span className="truncate">
                      <span className="font-medium text-ink">{m.email}</span>{' '}
                      <Badge tone="neutral">{ROLE_LABEL[m.role]}</Badge>
                    </span>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void removeMember(m.userId)}
                      className="text-bad hover:opacity-70 cursor-pointer"
                      aria-label={`Remove ${m.email}`}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="pt-4 border-t border-line space-y-2">
            <div className="eyebrow">Links for a lawyer</div>
            <div className="grid grid-cols-1 sm:grid-cols-[1fr_100px_auto] gap-2 items-end">
              <TextField label="Label" value={shareLabel} onChange={(e) => setShareLabel(e.target.value)} />
              <SelectField label="Expires" value={shareDays} onChange={(e) => setShareDays(e.target.value)}>
                <option value="7">7 days</option>
                <option value="14">14 days</option>
                <option value="30">30 days</option>
              </SelectField>
              <Button size="sm" variant="primary" disabled={busy} onClick={() => void createShare()}>
                <Link2 className="w-3.5 h-3.5 mr-1" /> Create
              </Button>
            </div>

            {createdUrl && (
              <div className="rounded-lg border border-ok/40 bg-ok-soft p-2.5 text-xs space-y-1">
                <div className="font-medium text-ok">Copy this link now. It is shown only once.</div>
                <div className="flex items-center gap-2">
                  <code className="truncate flex-1 font-mono text-ink">{createdUrl}</code>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => void navigator.clipboard?.writeText(createdUrl)}
                  >
                    <Copy className="w-3.5 h-3.5" />
                  </Button>
                </div>
              </div>
            )}

            {shares.length > 0 && (
              <ul className="divide-y divide-line border border-line rounded-lg">
                {shares.map((s) => (
                  <li key={s.id} className="px-3 py-2 flex items-center justify-between gap-2 text-xs">
                    <div className="min-w-0">
                      <div className="font-medium text-ink truncate">{s.label}</div>
                      <div className="text-faint font-mono">
                        Expires {formatDate(s.expiresAt)} · {s.viewCount} view{s.viewCount === 1 ? '' : 's'}
                      </div>
                    </div>
                    {s.revokedAt ? (
                      <Badge tone="neutral">Revoked</Badge>
                    ) : (
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void revokeShare(s.id)}>
                        Revoke
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </Card>
  );
}
