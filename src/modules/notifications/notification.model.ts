import { Schema, Types, model } from 'mongoose';
import type { NotificationPrefKey } from '../users/user.model';

export const NOTIFICATION_TYPES = [
  'booking_request',
  'booking_accepted',
  'booking_declined',
  'booking_expired',
  'booking_cancelled',
  'request_resolved',
  'marked_helpful',
  'new_message',
  'live_invite',
  'payment_succeeded',
  'payment_failed',
  'refund_update',
  'payout_update',
  'verification_update',
  'system',
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

/** Which preference toggle controls the push for each type (null = always sent). */
export const TYPE_TO_PREF: Record<NotificationType, NotificationPrefKey | null> = {
  booking_request: 'bookingUpdates',
  booking_accepted: 'bookingUpdates',
  booking_declined: 'bookingUpdates',
  booking_expired: 'bookingUpdates',
  booking_cancelled: 'bookingUpdates',
  request_resolved: 'requestResolved',
  marked_helpful: 'markedHelpful',
  new_message: 'newMessage',
  live_invite: 'liveInvites',
  payment_succeeded: 'payments',
  payment_failed: 'payments',
  refund_update: 'payments',
  payout_update: 'payments',
  verification_update: null,
  system: null,
};

export interface INotification {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  type: NotificationType;
  title: string;
  body: string;
  /** Deep-link info for the app: { bookingId, requestId, conversationId, … } */
  data: Record<string, string>;
  readAt?: Date;
  createdAt: Date;
}

const notificationSchema = new Schema<INotification>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    type: { type: String, enum: NOTIFICATION_TYPES, required: true },
    title: { type: String, required: true },
    body: { type: String, required: true },
    data: { type: Schema.Types.Mixed, default: {} },
    readAt: Date,
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

notificationSchema.index({ userId: 1, createdAt: -1 });
notificationSchema.index({ userId: 1, readAt: 1 });
notificationSchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 180 });

export const Notification = model<INotification>('Notification', notificationSchema);
