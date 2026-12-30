import { cert, getApps, initializeApp, type App } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import { env } from '../config/env';
import { logger } from '../config/logger';

export interface PushPayload {
  title: string;
  body: string;
  /** Deep-link data for the app (all values become strings). */
  data?: Record<string, string | number | boolean | null | undefined>;
  badge?: number;
}

let app: App | null = null;

function firebase(): App {
  if (app) return app;
  if (getApps().length) return (app = getApps()[0]!);
  if (!env.FIREBASE_SERVICE_ACCOUNT_BASE64) throw new Error('FIREBASE_SERVICE_ACCOUNT_BASE64 is not configured');
  const credentials = JSON.parse(Buffer.from(env.FIREBASE_SERVICE_ACCOUNT_BASE64, 'base64').toString('utf8'));
  app = initializeApp({ credential: cert(credentials) });
  return app;
}

const INVALID_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'messaging/invalid-argument',
]);

/** Sends to all device tokens. Returns tokens that are no longer valid so the caller can remove them. */
export interface PushResult {
  invalidTokens: string[];
  successCount: number;
  /** First error message when no device accepted the push. */
  error?: string;
}

export async function sendPush(tokens: string[], payload: PushPayload): Promise<PushResult> {
  if (!tokens.length) return { invalidTokens: [], successCount: 0, error: 'No registered devices' };
  if (env.PUSH_DRIVER === 'console') {
    logger.info({ tokens: tokens.length, ...payload }, '[push:console]');
    return { invalidTokens: [], successCount: tokens.length };
  }

  const data = Object.fromEntries(
    Object.entries(payload.data ?? {})
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => [k, String(v)]),
  );
  const res = await getMessaging(firebase()).sendEachForMulticast({
    tokens,
    notification: { title: payload.title, body: payload.body },
    data,
    apns: { payload: { aps: { sound: 'default', ...(payload.badge !== undefined ? { badge: payload.badge } : {}) } } },
    android: { priority: 'high', notification: { sound: 'default', channelId: 'default' } },
  });

  const invalidTokens: string[] = [];
  res.responses.forEach((r, i) => {
    if (!r.success && r.error && INVALID_TOKEN_CODES.has(r.error.code)) invalidTokens.push(tokens[i]!);
  });
  const firstError = res.responses.find((r) => !r.success)?.error?.message;
  return { invalidTokens, successCount: res.successCount, ...(res.successCount === 0 && firstError ? { error: firstError } : {}) };
}
