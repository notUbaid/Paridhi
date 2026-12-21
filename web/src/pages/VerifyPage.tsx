import { useState } from 'react';
import { CheckCircle2, ShieldCheck, XCircle } from 'lucide-react';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { Wordmark } from '../ui/Wordmark';

interface VerifyResult {
  hashOk: boolean;
  signatureOk: boolean;
  keyId: string | null;
  computedSha256: string;
  claimedSha256: string;
  parsedSummary: string | null;
  error?: string;
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.slice(i, i + 2), 16);
  }
  return bytes;
}

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64.trim());
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function pemToSpkiDer(pem: string): ArrayBuffer {
  const clean = pem
    .replace(/-----BEGIN PUBLIC KEY-----/g, '')
    .replace(/-----END PUBLIC KEY-----/g, '')
    .replace(/\s+/g, '');
  const bytes = b64ToBytes(clean);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Standalone client-side cryptographic verifier for Paridhi dossiers & evidence records.
 * Computes SHA-256 and verifies Ed25519 directly in the browser via WebCrypto — zero server trust required.
 */
export default function VerifyPage() {
  const [recordJson, setRecordJson] = useState('');
  const [publicKeyPem, setPublicKeyPem] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<VerifyResult | null>(null);

  const loadServerKey = async () => {
    setBusy(true);
    try {
      const res = await fetch('/api/evidence/public-key');
      const data = (await res.json()) as { publicKeyPem: string };
      setPublicKeyPem(data.publicKeyPem);
    } finally {
      setBusy(false);
    }
  };

  const verify = async () => {
    setBusy(true);
    setResult(null);
    try {
      const parsed = JSON.parse(recordJson) as {
        payload?: string;
        sha256?: string;
        signature?: string;
        keyId?: string;
      };
      if (typeof parsed.payload !== 'string' || typeof parsed.sha256 !== 'string' || typeof parsed.signature !== 'string') {
        throw new Error('JSON must include string fields: payload, sha256, and signature.');
      }
      let pem = publicKeyPem.trim();
      if (!pem) {
        const res = await fetch('/api/evidence/public-key');
        const data = (await res.json()) as { publicKeyPem: string };
        pem = data.publicKeyPem;
        setPublicKeyPem(pem);
      }

      const payloadBytes = new TextEncoder().encode(parsed.payload);
      const digest = await crypto.subtle.digest('SHA-256', payloadBytes);
      const computedSha256 = toHex(digest);
      const hashOk = computedSha256 === parsed.sha256.toLowerCase();

      const key = await crypto.subtle.importKey('spki', pemToSpkiDer(pem), { name: 'Ed25519' }, false, ['verify']);
      const sigBytes = b64ToBytes(parsed.signature);
      const signatureOk = await crypto.subtle.verify(
        'Ed25519',
        key,
        sigBytes.buffer.slice(sigBytes.byteOffset, sigBytes.byteOffset + sigBytes.byteLength) as ArrayBuffer,
        payloadBytes
      );

      let parsedSummary: string | null = null;
      try {
        const inner = JSON.parse(parsed.payload) as { kind?: string; status?: string; propertyId?: string; sampleData?: boolean };
        parsedSummary = `${inner.kind ?? 'RECORD'}${inner.propertyId ? ` · ${inner.propertyId}` : ''}${inner.status ? ` · ${inner.status}` : ''}${inner.sampleData ? ' · SAMPLE DEMO DATA' : ''}`;
      } catch {
        parsedSummary = null;
      }

      setResult({
        hashOk,
        signatureOk,
        keyId: parsed.keyId ?? null,
        computedSha256,
        claimedSha256: parsed.sha256,
        parsedSummary
      });
    } catch (err) {
      setResult({
        hashOk: false,
        signatureOk: false,
        keyId: null,
        computedSha256: '',
        claimedSha256: '',
        parsedSummary: null,
        error: err instanceof Error ? err.message : 'Verification failed.'
      });
    } finally {
      setBusy(false);
    }
  };

  const valid = result && !result.error && result.hashOk && result.signatureOk;
  // Keep helper used cleanly for external tooling inspection if needed
  void hexToBytes;

  return (
    <div className="min-h-screen bg-paper text-ink">
      <header className="border-b border-line bg-surface">
        <div className="max-w-4xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between">
          <a href="/" className="hover:opacity-80">
            <Wordmark />
          </a>
          <span className="eyebrow">Independent record verifier</span>
        </div>
      </header>

      <main className="max-w-4xl mx-auto px-4 sm:px-6 py-10 space-y-6">
        <div className="space-y-2">
          <h1 className="font-display text-3xl text-ink">Verify a Paridhi dossier or evidence record</h1>
          <p className="text-muted max-w-2xl">
            Paste any signed dossier or evidence JSON exported from Paridhi. Your browser checks the SHA-256 digest and
            Ed25519 signature locally using WebCrypto — nothing leaves your device.
          </p>
        </div>

        <Card title="Record input" icon={<ShieldCheck className="w-5 h-5" />}>
          <div className="space-y-4">
            <label className="block space-y-1.5">
              <span className="text-sm font-medium text-ink">Signed JSON (payload, sha256, signature)</span>
              <textarea
                rows={8}
                value={recordJson}
                onChange={(e) => setRecordJson(e.target.value)}
                placeholder='{"payload":"{...}","sha256":"...","signature":"...","keyId":"..."}'
                className="w-full rounded-xl border border-line-strong bg-surface p-3 font-mono text-xs text-ink placeholder:text-faint"
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-sm font-medium text-ink">Ed25519 public key (PEM)</span>
              <textarea
                rows={4}
                value={publicKeyPem}
                onChange={(e) => setPublicKeyPem(e.target.value)}
                placeholder="Leave blank to load this server's published public key, or paste an archived key."
                className="w-full rounded-xl border border-line-strong bg-surface p-3 font-mono text-xs text-ink placeholder:text-faint"
              />
            </label>

            <div className="flex flex-wrap gap-2">
              <Button variant="primary" disabled={busy || !recordJson.trim()} onClick={() => void verify()}>
                {busy ? 'Verifying…' : 'Verify signature'}
              </Button>
              <Button variant="secondary" disabled={busy} onClick={() => void loadServerKey()}>
                Load current public key
              </Button>
            </div>
          </div>
        </Card>

        {result && (
          <Card title="Verification result">
            {result.error ? (
              <div className="flex items-start gap-3 text-bad">
                <XCircle className="w-5 h-5 shrink-0 mt-0.5" />
                <div className="text-sm">{result.error}</div>
              </div>
            ) : (
              <div className="space-y-3 text-sm">
                <div className={`flex items-center gap-2 font-medium ${valid ? 'text-ok' : 'text-bad'}`}>
                  {valid ? <CheckCircle2 className="w-5 h-5" /> : <XCircle className="w-5 h-5" />}
                  {valid ? 'Authentic & untampered' : 'Verification failed — record may be altered or wrong key'}
                </div>
                {result.parsedSummary && <div className="text-ink-soft font-mono text-xs">{result.parsedSummary}</div>}
                <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs font-mono bg-paper/60 rounded-lg p-3 border border-line">
                  <div>
                    <dt className="text-muted">SHA-256 digest</dt>
                    <dd className={result.hashOk ? 'text-ok' : 'text-bad'}>{result.hashOk ? 'MATCH' : 'MISMATCH'}</dd>
                  </div>
                  <div>
                    <dt className="text-muted">Ed25519 signature</dt>
                    <dd className={result.signatureOk ? 'text-ok' : 'text-bad'}>{result.signatureOk ? 'VALID' : 'INVALID'}</dd>
                  </div>
                  <div className="sm:col-span-2 break-all">
                    <dt className="text-muted">Computed SHA-256</dt>
                    <dd className="text-ink">{result.computedSha256}</dd>
                  </div>
                  {result.keyId && (
                    <div>
                      <dt className="text-muted">Key ID</dt>
                      <dd className="text-ink">{result.keyId}</dd>
                    </div>
                  )}
                </dl>
              </div>
            )}
          </Card>
        )}
      </main>
    </div>
  );
}
