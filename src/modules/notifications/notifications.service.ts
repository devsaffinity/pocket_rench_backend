import type { Types } from 'mongoose';
import { enqueue, registerJobHandler } from '../../jobs/queue';
import { emitToUser } from '../../realtime/emitter';
import { sendPush } from '../../services/push';
import { toPage, skipFor } from '../../utils/pagination';
import { User, type NotificationPrefKey } from '../users/user.model';
import { Broadcast, NotificationDelivery, NotificationTemplate } from './broadcast.model';
import { Notification, TYPE_TO_PREF, type INotification, type NotificationType } from './notification.model';

type Id = string | Types.ObjectId;

export interface NotifyInput {
  title: string;
  body: string;
  data?: Record<string, string | Types.ObjectId | undefined | null>;
}

const cleanData = (data: NotifyInput['data']) =>
  Object.fromEntries(
    Object.entries(data ?? {})
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => [k, String(v)]),
  );

/**
 * Creates an in-app alert (Alerts / bell screen), emits it over the socket, and queues a push.
 * Chat messages are push-only so they don't flood the Alerts list.
 */
export async function notify(userId: Id, type: NotificationType, input: NotifyInput): Promise<void> {
  const data = cleanData(input.data);
  const { title, body, enabled } = await applyTemplate(type, input.title, input.body);
  if (type !== 'new_message') {
    const doc = await Notification.create({ userId, type, title, body, data });
    emitToUser(userId, 'notification:new', serializeNotification(doc.toObject()));
    data.notificationId = String(doc._id);
  }
  // Admins can switch off the push for a type; the in-app alert is still kept.
  if (enabled) await enqueue('push', { userId: String(userId), title, body, data: { ...data, type } });
}

let templateCache: { at: number; byType: Map<string, { titleTemplate: string; bodyTemplate: string; enabled: boolean }> } | null =
  null;

export function clearTemplateCache() {
  templateCache = null;
}

/** Admin wording overrides: `{{title}}` / `{{body}}` are replaced with the default text. */
async function applyTemplate(type: string, title: string, body: string) {
  if (!templateCache || Date.now() - templateCache.at > 30_000) {
    const rows = await NotificationTemplate.find().lean();
    templateCache = { at: Date.now(), byType: new Map(rows.map((r) => [r._id, r])) };
  }
  const t = templateCache.byType.get(type);
  if (!t) return { title, body, enabled: true };
  const fill = (tpl: string) => tpl.replaceAll('{{title}}', title).replaceAll('{{body}}', body).trim();
  return { title: fill(t.titleTemplate) || title, body: fill(t.bodyTemplate) || body, enabled: t.enabled };
}

export function serializeNotification(n: INotification) {
  return {
    id: String(n._id),
    type: n.type,
    title: n.title,
    body: n.body,
    data: n.data ?? {},
    read: Boolean(n.readAt),
    createdAt: n.createdAt,
  };
}

export async function listNotifications(userId: string, page: number, limit: number) {
  const filter = { userId };
  const [items, total] = await Promise.all([
    Notification.find(filter).sort({ createdAt: -1 }).skip(skipFor(page, limit)).limit(limit).lean(),
    Notification.countDocuments(filter),
  ]);
  return toPage(items.map(serializeNotification), total, page, limit);
}

export const unreadCount = (userId: string) => Notification.countDocuments({ userId, readAt: null });

export async function markRead(userId: string, id: string) {
  await Notification.updateOne({ _id: id, userId, readAt: null }, { readAt: new Date() });
  return { unread: await unreadCount(userId) };
}

export async function markAllRead(userId: string) {
  await Notification.updateMany({ userId, readAt: null }, { readAt: new Date() });
  return { unread: 0 };
}

registerJobHandler('push', async ({ userId, title, body, data, deliveryId, broadcastId }) => {
  const user = await User.findById(userId).select('+fcmTokens notificationPrefs status fullName').lean();
  if (!user || user.status !== 'active' || !user.fcmTokens?.length) return;
  const prefKey = TYPE_TO_PREF[(data?.type ?? 'system') as NotificationType];
  const prefs = (user.notificationPrefs ?? {}) as Partial<Record<NotificationPrefKey, boolean>>;
  if (prefKey && prefs[prefKey] === false) return;

  const badge = await unreadCount(userId);
  let result: Awaited<ReturnType<typeof sendPush>>;
  try {
    result = await sendPush(
      user.fcmTokens.map((t) => t.token),
      { title, body, data, badge },
    );
  } catch (err) {
    result = { invalidTokens: [], successCount: 0, error: err instanceof Error ? err.message : 'Push failed' };
  }
  if (result.invalidTokens.length)
    await User.updateOne({ _id: userId }, { $pull: { fcmTokens: { token: { $in: result.invalidTokens } } } });

  // Delivery log for the admin panel (chat pushes are too noisy to keep).
  if (data?.type === 'new_message') return;
  const status = result.successCount > 0 ? 'sent' : 'failed';
  if (deliveryId) {
    await NotificationDelivery.updateOne(
      { _id: deliveryId },
      { status, error: result.error ?? null, $inc: { attempts: 1 } },
    );
  } else {
    await NotificationDelivery.create({
      userId,
      recipientName: user.fullName,
      source: broadcastId ? 'broadcast' : (data?.type ?? 'system'),
      broadcastId: broadcastId ?? null,
      title,
      body,
      data: data ?? {},
      status,
      error: result.error ?? null,
    });
  }
  if (broadcastId && status === 'sent') await Broadcast.updateOne({ _id: broadcastId }, { $inc: { deliveredCount: 1 } });
});
