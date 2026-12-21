import { FileSignature, Printer } from 'lucide-react';
import type { Dossier, PropertyRecord } from '@shared/types';
import { formatDateTime } from '../format';
import { Button } from '../ui/Button';
import { Modal } from './Modal';

interface Section63CertModalProps {
  open: boolean;
  onClose: () => void;
  dossier: Dossier;
  property: PropertyRecord;
}

/**
 * Printable draft template aligned with the Schedule to Section 63 of the Bharatiya Sakshya
 * Adhiniyam, 2023. Certificates must be reviewed and personally signed by the responsible
 * custodian and/or expert; admissibility is solely for the court to decide.
 */
export function Section63CertModal({ open, onClose, dossier, property }: Section63CertModalProps) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="xl"
      icon={<FileSignature className="w-4 h-4 text-ink-soft" />}
      title="Draft Section 63 BSA 2023 Certificate (unsigned template)"
      footer={
        <>
          <span className="text-xs text-muted">Must be reviewed by your advocate &amp; signed by people — not software.</span>
          <div className="flex gap-2">
            <Button size="sm" variant="secondary" icon={<Printer className="w-3.5 h-3.5" />} onClick={() => window.print()}>
              Print draft
            </Button>
            <Button size="sm" variant="primary" onClick={onClose}>
              Close
            </Button>
          </div>
        </>
      }
    >
      <div className="p-6 space-y-5 text-sm leading-relaxed text-ink">
        <div className="rounded-lg border border-warn-line bg-warn-soft p-3 text-xs text-warn">
          <strong>Draft worksheet only — not legal advice.</strong> Section 63 of the Bharatiya Sakshya Adhiniyam, 2023
          requires signed declarations in the statutory Schedule format by the responsible person (Part A) and expert
          (Part B) as applicable. Have your practising advocate approve wording prior to court filing.
        </div>

        <section className="space-y-2 border-b border-line pb-4">
          <h3 className="font-display text-heading">Electronic Record Particulars</h3>
          <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-2 text-xs font-mono">
            <div><dt className="text-muted">Property</dt><dd>{property.name} ({property.surveyNumber})</dd></div>
            <div><dt className="text-muted">Location</dt><dd>{property.location.village}, {property.location.district}, {property.location.state}</dd></div>
            <div><dt className="text-muted">Dossier ID</dt><dd>{dossier.id}</dd></div>
            <div><dt className="text-muted">Generated</dt><dd>{formatDateTime(dossier.generatedAt)}</dd></div>
            <div className="sm:col-span-2 break-all"><dt className="text-muted">SHA-256 Digest</dt><dd>{dossier.sha256}</dd></div>
            <div className="sm:col-span-2 break-all"><dt className="text-muted">Evidence Merkle Root ({dossier.evidenceCount} records)</dt><dd>{dossier.evidenceMerkleRoot}</dd></div>
            <div><dt className="text-muted">Signing Algorithm / Key ID</dt><dd>{dossier.algorithm} · {dossier.keyId}</dd></div>
          </dl>
        </section>

        <section className="space-y-2 border-b border-line pb-4">
          <h3 className="font-display text-heading">Part A — Declaration by Party / Lawful Custodian</h3>
          <p className="text-ink-soft">
            I, ____________________________________, residing at ____________________________________, declare that the
            electronic record identified above (Dossier ID <span className="font-mono">{dossier.id}</span>) was produced
            through the Paridhi monitoring system used regularly in the ordinary course of managing the parcel at{' '}
            {property.surveyNumber}. Throughout the relevant period, the system operated properly (or any disruption is
            noted separately). To the best of my knowledge, the record is an accurate reproduction of the information
            received and maintained.
          </p>
          <div className="grid grid-cols-2 gap-6 pt-4 text-xs text-muted">
            <div className="border-t border-line-strong pt-1">Signature &amp; Full Name</div>
            <div className="border-t border-line-strong pt-1">Date &amp; Place</div>
          </div>
        </section>

        <section className="space-y-2">
          <h3 className="font-display text-heading">Part B — Declaration by Technical / System Custodian (Expert)</h3>
          <p className="text-ink-soft">
            I, ____________________________________ (Designation: ________________________), certify that the SHA-256
            hash value (<span className="font-mono break-all">{dossier.sha256}</span>) and Ed25519 signature (Key ID{' '}
            <span className="font-mono">{dossier.keyId}</span>) correspond to the exact canonical bytes stored by Paridhi
            upon receipt, and have been verified independently using the public key published at{' '}
            <span className="font-mono">/api/evidence/public-key</span>.
          </p>
          <div className="grid grid-cols-2 gap-6 pt-4 text-xs text-muted">
            <div className="border-t border-line-strong pt-1">Signature, Name &amp; Designation</div>
            <div className="border-t border-line-strong pt-1">Date &amp; Place</div>
          </div>
        </section>
      </div>
    </Modal>
  );
}
