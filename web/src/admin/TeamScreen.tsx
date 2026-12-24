import { useState, type FormEvent } from 'react';
import { Plus, Users } from 'lucide-react';
import type { StaffMember, StaffRole } from '@shared/types';
import { api, errorMessage } from '../api';
import { Modal } from '../components/Modal';
import { Button } from '../ui/Button';
import { Avatar, EmptyState } from '../ui/Card';
import { FormActions, FormError, SelectField, TextField } from '../ui/forms';
import { useAdmin } from './context';
import { PageHeader } from './parts';

const ROLE: Record<StaffRole, { name: string; can: string }> = {
  ops: { name: 'Office', can: 'Runs everything in the staff console' },
  inspector: { name: 'Inspector', can: 'Visits the plots assigned to them' },
  advocate: { name: 'Advocate', can: 'Handles the legal side of the plots assigned to them' }
};

/** Who works on the plots, and what they may do. */
export default function TeamScreen() {
  const { overview, run, ask } = useAdmin();
  const [editing, setEditing] = useState<StaffMember | 'new' | null>(null);
  const plotsOf = (userId: string) => overview.plots.filter((plot) => plot.inspectorUserId === userId || plot.advocateUserId === userId).length;

  const remove = async (member: StaffMember) => {
    const yes = await ask({
      title: `Remove ${member.displayName}?`,
      message: 'They can no longer open the staff console, and their plots are left without them. What they recorded is kept.',
      action: 'Remove',
      danger: true
    });
    if (yes) await run(() => api.staff.removeStaff(member.userId), `${member.displayName} is removed`);
  };

  return (
    <div className="max-w-4xl space-y-6">
      <PageHeader title="Team">
        <Button variant="brand" icon={<Plus className="w-4 h-4" />} onClick={() => setEditing('new')}>
          Add someone
        </Button>
      </PageHeader>
      <div className="rounded-card border border-line bg-surface shadow-card overflow-hidden">
        {overview.staff.length === 0 && (
          <EmptyState icon={<Users className="w-5 h-5" />} title="Nobody yet">
            Add your inspectors and advocates, then choose who looks after each plot.
          </EmptyState>
        )}
        <ul className="divide-y divide-line">
          {overview.staff.map((member) => {
            const plots = plotsOf(member.userId);
            return (
              <li key={member.userId} className="flex flex-wrap items-center gap-x-4 gap-y-3 px-5 py-4">
                <Avatar name={member.displayName} />
                <div className="min-w-0 flex-1 basis-52">
                  <div className="font-medium text-ink truncate">
                    {member.displayName}
                    {member.staffCode && <span className="font-normal text-muted"> · {member.staffCode}</span>}
                  </div>
                  <div className="text-small text-muted truncate">{member.email}</div>
                </div>
                <div className="text-sm sm:w-40">
                  <div className="text-ink">{ROLE[member.role].name}</div>
                  {member.role !== 'ops' && (
                    <div className="text-small text-muted">
                      {plots} plot{plots === 1 ? '' : 's'}
                    </div>
                  )}
                </div>
                <div className="flex gap-2">
                  <Button size="sm" onClick={() => setEditing(member)}>
                    Edit
                  </Button>
                  <Button size="sm" variant="ghost" className="!text-bad" onClick={() => void remove(member)}>
                    Remove
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      </div>
      {editing && <MemberWindow member={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
    </div>
  );
}

function MemberWindow({ member, onClose }: { member: StaffMember | null; onClose: () => void }) {
  const { run } = useAdmin();
  const [form, setForm] = useState({
    email: member?.email ?? '',
    role: member?.role ?? ('inspector' as StaffRole),
    displayName: member?.displayName ?? '',
    staffCode: member?.staffCode ?? ''
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.staff.addStaff({ email: form.email.trim(), role: form.role, displayName: form.displayName.trim(), staffCode: form.staffCode.trim() });
      void run(() => Promise.resolve(), `${form.displayName.trim()} is saved`);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <Modal open size="md" title={member ? `Edit ${member.displayName}` : 'Add someone'} onClose={onClose}>
      <form onSubmit={(event) => void save(event)} className="p-5 sm:p-6 space-y-4">
        <TextField
          label="Email"
          type="email"
          required
          maxLength={200}
          disabled={member !== null}
          hint={member ? undefined : 'They need to create an account on the website with this email first.'}
          value={form.email}
          onChange={(e) => setForm({ ...form, email: e.target.value })}
        />
        <TextField label="Name" required maxLength={120} hint="Owners see this name." value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} />
        <SelectField label="Role" hint={`${ROLE[form.role].can}.`} value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as StaffRole })}>
          {Object.entries(ROLE).map(([value, role]) => (
            <option key={value} value={value}>
              {role.name}
            </option>
          ))}
        </SelectField>
        <TextField label={form.role === 'advocate' ? 'Enrolment number' : 'Staff ID'} maxLength={40} value={form.staffCode} onChange={(e) => setForm({ ...form, staffCode: e.target.value })} />
        <FormError message={error} />
        <FormActions busy={busy} submitLabel="Save" onCancel={onClose} />
      </form>
    </Modal>
  );
}
