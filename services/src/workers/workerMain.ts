/**
 * Standalone control-plane worker runner (`npm run workers`):
 *   - Heartbeat watchdog (every 15 s): offline + pre-tamper sabotage escalation
 *   - Notification outbox dispatcher (every 5 s): Email / WhatsApp / SMS / Webhook
 *   - Retention GC (every 60 min): deletes expired unlocked R2 probes/keyframes + old heartbeats
 * Exposes a minimal /healthz HTTP endpoint and handles SIGINT/SIGTERM gracefully.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config.js';
import { EvidenceSigner } from '../evidence.js';
import { logger } from '../logger.js';
import { ResendEmailProvider, UnconfiguredProvider } from '../notifications/email.js';
import { WebPushProvider } from '../notifications/push.js';
import { Msg91SmsProvider } from '../notifications/sms.js';
import type { NotificationProvider } from '../notifications/types.js';
import { WhatsAppCloudProvider } from '../notifications/whatsapp.js';
import { runCaveatExpiryTick } from './caveatWatcher.js';
import { runDigestTick } from './digestWorker.js';
import { runHeartbeatWatchdogTick } from './heartbeatWatchdog.js';
import { runOutboxDispatchTick } from './outboxDispatcher.js';
import { runRetentionGcTick } from './retentionGc.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const envFile = path.join(root, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

function buildProviders(cameraStore: import('../cameraStore.js').CameraStore): Record<string, NotificationProvider> {
  const email =
    process.env.RESEND_API_KEY && process.env.NOTIFICATION_EMAIL_FROM
      ? new ResendEmailProvider({
          apiKey: process.env.RESEND_API_KEY,
          fromAddress: process.env.NOTIFICATION_EMAIL_FROM,
          apiBaseUrl: process.env.RESEND_API_BASE_URL
        })
      : new UnconfiguredProvider('email');
  const whatsapp =
    process.env.WHATSAPP_PHONE_NUMBER_ID && process.env.WHATSAPP_ACCESS_TOKEN && process.env.WHATSAPP_APP_SECRET
      ? new WhatsAppCloudProvider({
          phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID,
          accessToken: process.env.WHATSAPP_ACCESS_TOKEN,
          appSecret: process.env.WHATSAPP_APP_SECRET
        })
      : new UnconfiguredProvider('whatsapp');
  const dltMap: Record<string, string> = {};
  if (process.env.MSG91_DLT_TEMPLATE_MAP) {
    try {
      Object.assign(dltMap, JSON.parse(process.env.MSG91_DLT_TEMPLATE_MAP));
    } catch {
      logger.warn('Invalid JSON in MSG91_DLT_TEMPLATE_MAP; SMS templates disabled');
    }
  }
  const sms =
    process.env.MSG91_AUTH_KEY && process.env.MSG91_SENDER_ID
      ? new Msg91SmsProvider({
          authKey: process.env.MSG91_AUTH_KEY,
          senderId: process.env.MSG91_SENDER_ID,
          dltTemplateMap: dltMap
        })
      : new UnconfiguredProvider('sms');
  const push =
    process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY
      ? new WebPushProvider(
          {
            publicKey: process.env.VAPID_PUBLIC_KEY.trim(),
            privateKey: process.env.VAPID_PRIVATE_KEY.trim(),
            subject: (process.env.VAPID_SUBJECT ?? 'mailto:alerts@paridhi.local').trim()
          },
          (userId) => cameraStore.listPushSubscriptions(userId),
          async (endpoint) => {
            await cameraStore.deletePushSubscription(endpoint);
          }
        )
      : new UnconfiguredProvider('push');
  return { email, whatsapp, sms, push };
}

async function main() {
  const config = loadConfig();
  if (!config.store || !config.cameraStore || !config.storage) {
    logger.warn('Control workers idle: DATABASE_URL is not configured');
    process.exit(0);
  }
  const signer = new EvidenceSigner(config.signingKey);
  const providers = buildProviders(config.cameraStore);
  const appBaseUrl = process.env.PARIDHI_APP_URL ?? 'http://localhost:4000';
  const healthPort = Number(process.env.WORKER_HEALTH_PORT) || 4010;
  let lastTickAt = new Date().toISOString();
  let stopped = false;

  const healthServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', lastTickAt }));
  });
  healthServer.listen(healthPort, () => {
    logger.info('Control worker health server started', { port: healthPort });
  });

  const wdTimer = setInterval(async () => {
    if (stopped) return;
    try {
      const report = await runHeartbeatWatchdogTick({
        cameraStore: config.cameraStore!,
        store: config.store!,
        signer,
        appBaseUrl,
        opsAlertEmail: config.opsAlertEmail,
        opsWebhookUrl: config.opsWebhookUrl
      });
      lastTickAt = new Date().toISOString();
      if (report.wentOffline > 0) logger.info('Watchdog tick', report as unknown as Record<string, unknown>);
    } catch (error) {
      logger.error('Watchdog tick failed', { error });
    }
  }, 15_000);

  const outboxTimer = setInterval(async () => {
    if (stopped) return;
    try {
      const report = await runOutboxDispatchTick({
        cameraStore: config.cameraStore!,
        store: config.store,
        providers,
        opsWebhookSecret: config.opsWebhookSecret,
        allowPrivateWebhooks: config.allowPrivateWebhooks
      });
      lastTickAt = new Date().toISOString();
      if (report.claimed > 0) logger.info('Outbox tick', report as unknown as Record<string, unknown>);
    } catch (error) {
      logger.error('Outbox tick failed', { error });
    }
  }, 5_000);

  const gcTimer = setInterval(async () => {
    if (stopped) return;
    try {
      const report = await runRetentionGcTick({
        cameraStore: config.cameraStore!,
        storage: config.storage!
      });
      logger.info('Retention GC tick', report as unknown as Record<string, unknown>);
    } catch (error) {
      logger.error('Retention GC tick failed', { error });
    }
  }, 60 * 60_000);

  const caveatTimer = setInterval(async () => {
    if (stopped) return;
    try {
      const report = await runCaveatExpiryTick({
        store: config.store!,
        cameraStore: config.cameraStore!,
        appBaseUrl
      });
      if (report.alertsQueued > 0) logger.info('Caveat expiry tick', report as unknown as Record<string, unknown>);
    } catch (error) {
      logger.error('Caveat expiry tick failed', { error });
    }
  }, 6 * 60 * 60_000);

  const digestTimer = setInterval(async () => {
    if (stopped) return;
    try {
      const report = await runDigestTick({
        store: config.store!,
        cameraStore: config.cameraStore!,
        appBaseUrl,
        groqApiKey: process.env.GROQ_API_KEY?.trim() || null,
        groqModel: process.env.GROQ_DIGEST_MODEL?.trim() || 'qwen/qwen3.8-27b'
      });
      if (report.digestsQueued > 0) logger.info('Property digest tick', report as unknown as Record<string, unknown>);
    } catch (error) {
      logger.error('Property digest tick failed', { error });
    }
  }, 30 * 60_000);

  const shutdown = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(wdTimer);
    clearInterval(outboxTimer);
    clearInterval(gcTimer);
    clearInterval(caveatTimer);
    clearInterval(digestTimer);
    healthServer.close(() => {
      logger.info('Control workers stopped cleanly');
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error) => {
  logger.error('Control workers crashed', { error });
  process.exit(1);
});
