import { useEffect, useState } from 'react';
import { Bell, CheckCircle2 } from 'lucide-react';
import type { DigestCadence, NotificationPreference } from '@shared/camera';
import type { PropertyRecord } from '@shared/types';
import { api, errorMessage } from '../api';
import { Modal } from '../components/Modal';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { FormError, SelectField, TextField } from '../ui/forms';
import { useOwnerApi } from './ownerApi';

interface NotificationPrefsModalProps {
  property: PropertyRecord;
  open: boolean;
  onClose: () => void;
  onSaved: () => void;
}

export function NotificationPrefsModal({ property, open, onClose, onSaved }: NotificationPrefsModalProps) {
  const ownerApi = useOwnerApi();
  const [pref, setPref] = useState<NotificationPreference | null>(null);
  const [verifiedPhone, setVerifiedPhone] = useState<string | null>(null);
  const [otpSent, setOtpSent] = useState(false);
  const [otpCode, setOtpCode] = useState('');
  const [otpBusy, setOtpBusy] = useState(false);
  const [otpMessage, setOtpMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || ownerApi.demo) return;
    let active = true;
    ownerApi
      .getNotificationPrefs(property.id)
      .then((loaded) => {
        if (!active) return;
        setPref(loaded);
        setVerifiedPhone(loaded.whatsappVerifiedAt ? loaded.whatsappPhoneE164 : null);
        setOtpSent(false);
        setOtpCode('');
        setOtpMessage(null);
      })
      .catch((err) => {
        if (active) setError(errorMessage(err));
      });
    return () => {
      active = false;
    };
  }, [open, ownerApi, property.id]);

  const sendOtp = async () => {
    if (!pref?.whatsappPhoneE164) {
      setError('Enter your WhatsApp number in E.164 format first (e.g. +14085550192).');
      return;
    }
    setOtpBusy(true);
    setError(null);
    setOtpMessage(null);
    try {
      await ownerApi.verifyWhatsApp(property.id, pref.whatsappPhoneE164);
      setOtpSent(true);
      setOtpMessage('6-digit code sent via WhatsApp. Enter it below within 10 minutes.');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setOtpBusy(false);
    }
  };

  const confirmOtp = async () => {
    const trimmed = otpCode.trim();
    if (!/^\d{6}$/.test(trimmed)) {
      setError('Enter the 6-digit verification code.');
      return;
    }
    setOtpBusy(true);
    setError(null);
    setOtpMessage(null);
    try {
      const updated = await ownerApi.confirmWhatsApp(property.id, trimmed);
      setPref(updated);
      setVerifiedPhone(updated.whatsappVerifiedAt ? updated.whatsappPhoneE164 : null);
      setOtpSent(false);
      setOtpCode('');
      setOtpMessage('WhatsApp number verified.');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setOtpBusy(false);
    }
  };

  const isWhatsappVerified = Boolean(pref?.whatsappVerifiedAt && pref.whatsappPhoneE164 && pref.whatsappPhoneE164 === verifiedPhone);

  const toggleBrowserPush = async (enable: boolean) => {
    if (!pref) return;
    setError(null);
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
      setError('This browser does not support Web Push notifications.');
      return;
    }
    try {
      const reg = await navigator.serviceWorker.register('/sw.js');
      if (!enable) {
        const sub = await reg.pushManager.getSubscription();
        if (sub) {
          await ownerApi.unsubscribePush(sub.endpoint).catch(() => undefined);
          await sub.unsubscribe();
        }
        setPref({ ...pref, pushEnabled: false });
        return;
      }
      const vapid = await api.getVapidPublicKey();
      if (!vapid.configured || !vapid.publicKey) {
        setError('Web Push VAPID keys are not configured on this server yet.');
        return;
      }
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        setError('Browser notification permission was denied.');
        return;
      }
      const pad = vapid.publicKey.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(vapid.publicKey.length / 4) * 4, '=');
      const raw = atob(pad);
      const appKey = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) appKey[i] = raw.charCodeAt(i);
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: appKey });
      const json = sub.toJSON();
      if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
        throw new Error('Incomplete push subscription returned by browser.');
      }
      await ownerApi.subscribePush({ endpoint: json.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth } });
      setPref({ ...pref, pushEnabled: true });
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const save = async () => {
    if (!pref) return;
    setBusy(true);
    setError(null);
    try {
      await ownerApi.saveNotificationPrefs(property.id, pref);
      onSaved();
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="md"
      icon={<Bell className="w-4 h-4 text-ink-soft" />}
      title="Alert preferences"
      footer={
        <>
          <span className="text-xs text-muted">Quiet hours use {property.owner.timeZone}</span>
          <div className="flex gap-2">
            <Button variant="secondary" size="sm" onClick={onClose}>
              Cancel
            </Button>
            {!ownerApi.demo && (
              <Button variant="primary" size="sm" disabled={busy || !pref} onClick={() => void save()}>
                {busy ? 'Saving…' : 'Save'}
              </Button>
            )}
          </div>
        </>
      }
    >
      <div className="p-6 space-y-4 text-sm">
        {ownerApi.demo ? (
          <p className="text-muted">
            In customer accounts, owners configure Email, WhatsApp (two-way quick replies), TRAI DLT SMS fallback, and quiet
            hours in their local time zone ({property.owner.timeZone}), while critical tamper alerts can bypass quiet hours.
          </p>
        ) : !pref ? (
          <p className="text-muted">{error ?? 'Loading preferences…'}</p>
        ) : (
          <>
            <label className="flex items-center justify-between gap-3">
              <span className="text-ink">Email alerts</span>
              <input type="checkbox" checked={pref.emailEnabled} onChange={(e) => setPref({ ...pref, emailEnabled: e.target.checked })} />
            </label>
            <label className="flex items-center justify-between gap-3">
              <span className="text-ink">WhatsApp alerts (verified utility template)</span>
              <input type="checkbox" checked={pref.whatsappEnabled} onChange={(e) => setPref({ ...pref, whatsappEnabled: e.target.checked })} />
            </label>
            {pref.whatsappEnabled && (
              <div className="space-y-2 rounded-lg border border-line bg-paper/40 p-3">
                <div className="flex items-end gap-2">
                  <div className="flex-1">
                    <TextField
                      label="WhatsApp number (E.164)"
                      placeholder="+14085550192"
                      value={pref.whatsappPhoneE164 ?? ''}
                      onChange={(e) => {
                        setPref({ ...pref, whatsappPhoneE164: e.target.value || null });
                        setOtpSent(false);
                        setOtpMessage(null);
                      }}
                    />
                  </div>
                  {isWhatsappVerified ? (
                    <Badge tone="ok">
                      <CheckCircle2 className="w-3.5 h-3.5 mr-1 inline" />
                      Verified
                    </Badge>
                  ) : (
                    <Button variant="secondary" size="sm" disabled={otpBusy || !pref.whatsappPhoneE164} onClick={() => void sendOtp()}>
                      {otpBusy ? 'Sending…' : otpSent ? 'Resend code' : 'Send code'}
                    </Button>
                  )}
                </div>
                {otpSent && !isWhatsappVerified && (
                  <div className="flex items-end gap-2 pt-1">
                    <div className="flex-1">
                      <TextField
                        label="6-digit WhatsApp code"
                        placeholder="123456"
                        inputMode="numeric"
                        maxLength={6}
                        value={otpCode}
                        onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                      />
                    </div>
                    <Button variant="primary" size="sm" disabled={otpBusy || otpCode.length !== 6} onClick={() => void confirmOtp()}>
                      {otpBusy ? 'Verifying…' : 'Verify'}
                    </Button>
                  </div>
                )}
                {otpMessage && <p className="text-xs text-ok">{otpMessage}</p>}
              </div>
            )}
            <label className="flex items-center justify-between gap-3">
              <span className="text-ink">Browser push alerts</span>
              <input
                type="checkbox"
                checked={pref.pushEnabled}
                onChange={(e) => void toggleBrowserPush(e.target.checked)}
              />
            </label>
            <label className="flex items-center justify-between gap-3">
              <span className="text-ink">SMS fallback if WhatsApp fails</span>
              <input type="checkbox" checked={pref.smsFallbackEnabled} onChange={(e) => setPref({ ...pref, smsFallbackEnabled: e.target.checked })} />
            </label>
            {pref.smsFallbackEnabled && (
              <TextField
                label="SMS number (E.164)"
                placeholder="+14085550192"
                value={pref.smsPhoneE164 ?? ''}
                onChange={(e) => setPref({ ...pref, smsPhoneE164: e.target.value || null })}
              />
            )}
            <div className="grid grid-cols-2 gap-3 pt-1">
              <TextField
                label="Quiet hours start"
                type="time"
                value={pref.quietHoursStart ?? ''}
                onChange={(e) => setPref({ ...pref, quietHoursStart: e.target.value || null })}
              />
              <TextField
                label="Quiet hours end"
                type="time"
                value={pref.quietHoursEnd ?? ''}
                onChange={(e) => setPref({ ...pref, quietHoursEnd: e.target.value || null })}
              />
            </div>
            <label className="flex items-center justify-between gap-3">
              <span className="text-ink">Allow critical sabotage alerts during quiet hours</span>
              <input
                type="checkbox"
                checked={pref.bypassQuietForCritical}
                onChange={(e) => setPref({ ...pref, bypassQuietForCritical: e.target.checked })}
              />
            </label>
            <SelectField
              label="Routine summary digest"
              value={pref.digestCadence}
              onChange={(e) => setPref({ ...pref, digestCadence: e.target.value as DigestCadence })}
            >
              <option value="weekly">Weekly</option>
              <option value="daily">Daily</option>
              <option value="off">Off</option>
            </SelectField>
            <FormError message={error} />
          </>
        )}
      </div>
    </Modal>
  );
}
