import { Schema, Types, model } from 'mongoose';

export const BROADCAST_AUDIENCES = {
  'All Registered Car Owners & Mechanics': ['customer', 'mechanic'],
  'All Car Owners': ['customer'],
  'All Mechanics': ['mechanic'],
} as const;
export type BroadcastAudience = keyof typeof BROADCAST_AUDIENCES;

export interface IBroadcast {
  _id: Types.ObjectId;
  title: string;
  body: string;
  audienceSummary: BroadcastAudience;
  deepLink: string;
  status: 'draft' | 'scheduled' | 'sent' | 'failed';
  scheduledOrSentAt: Date;
  recipientsCount: number;
  deliveredCount: number;
  openedCount: number;
  createdBy: Types.ObjectId;
  createdByName: string;
  createdAt: Date;
}

const broadcastSchema = new Schema<IBroadcast>(
  {
    title: { type: String, required: true, maxlength: 120 },
    body: { type: String, required: true, maxlength: 1000 },
    audienceSummary: { type: String, enum: Object.keys(BROADCAST_AUDIENCES), required: true },
    deepLink: { type: String, default: '' },
    status: { type: String, enum: ['draft', 'scheduled', 'sent', 'failed'], default: 'sent' },
    scheduledOrSentAt: { type: Date, default: () => new Date() },
    recipientsCount: { type: Number, default: 0 },
    deliveredCount: { type: Number, default: 0 },
    openedCount: { type: Number, default: 0 },
    createdBy: { type: Schema.Types.ObjectId, required: true },
    createdByName: { type: String, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

export const Broadcast = model<IBroadcast>('Broadcast', broadcastSchema);

/** One row per push attempt to one user (for the admin delivery log and retries). */
export interface INotificationDelivery {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  recipientName: string;
  /** Notification type, or `broadcast` for admin broadcasts. */
  source: string;
  broadcastId?: Types.ObjectId | null;
  title: string;
  body: string;
  data: Record<string, string>;
  status: 'sent' | 'delivered' | 'opened' | 'failed';
  error?: string | null;
  attempts: number;
  createdAt: Date;
}

const deliverySchema = new Schema<INotificationDelivery>(
  {
    userId: { type: Schema.Types.ObjectId, required: true, index: true },
    recipientName: { type: String, default: '' },
    source: { type: String, required: true, index: true },
    broadcastId: { type: Schema.Types.ObjectId, default: null, index: true },
    title: String,
    body: String,
    data: { type: Schema.Types.Mixed, default: {} },
    status: { type: String, enum: ['sent', 'delivered', 'opened', 'failed'], required: true, index: true },
    error: { type: String, default: null },
    attempts: { type: Number, default: 1 },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
deliverySchema.index({ createdAt: -1 });
// Keep 90 days of delivery history.
deliverySchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 3600 });

export const NotificationDelivery = model<INotificationDelivery>('NotificationDelivery', deliverySchema);

/**
 * Admin overrides for the wording of automatic notifications. `{{title}}` and `{{body}}` stand
 * for the default text, so admins can reword or prefix without losing the details.
 */
export interface INotificationTemplate {
  _id: string; // notification type
  titleTemplate: string;
  bodyTemplate: string;
  enabled: boolean;
  updatedAt: Date;
}

const templateSchema = new Schema<INotificationTemplate>(
  {
    _id: { type: String, required: true },
    titleTemplate: { type: String, default: '{{title}}', maxlength: 200 },
    bodyTemplate: { type: String, default: '{{body}}', maxlength: 1000 },
    enabled: { type: Boolean, default: true },
  },
  { timestamps: { createdAt: false, updatedAt: true } },
);

export const NotificationTemplate = model<INotificationTemplate>('NotificationTemplate', templateSchema);
