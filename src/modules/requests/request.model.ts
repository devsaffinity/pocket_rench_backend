import { Schema, Types, model } from 'mongoose';
import type { MediaKind } from '../media/media.model';

export const URGENCY_LEVELS = ['low', 'normal', 'urgent'] as const;
export type Urgency = (typeof URGENCY_LEVELS)[number];

/** open = no mechanic working on it yet; in_progress = a paid booking is waiting/active. */
export const REQUEST_STATUSES = ['open', 'in_progress', 'resolved', 'cancelled'] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];

export interface RequestAttachment {
  mediaId: Types.ObjectId;
  key: string;
  kind: MediaKind;
  mimeType: string;
  size: number;
  name?: string;
  thumbKey?: string;
  durationSec?: number;
}

export interface ISupportRequest {
  _id: Types.ObjectId;
  customerId: Types.ObjectId;
  title: string;
  /** specialty slug (engine, electrical, …) */
  category: string;
  vehicle: { make: string; model: string; year: number; engine?: string };
  urgency: Urgency;
  description: string;
  attachments: RequestAttachment[];
  status: RequestStatus;
  activeBookingId?: Types.ObjectId | null;
  resolvedAt?: Date;
  cancelledAt?: Date;
  /** Admin moderation. */
  removedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const attachmentSchema = new Schema<RequestAttachment>(
  {
    mediaId: { type: Schema.Types.ObjectId, ref: 'Media', required: true },
    key: { type: String, required: true },
    kind: { type: String, required: true },
    mimeType: String,
    size: Number,
    name: String,
    thumbKey: String,
    durationSec: Number,
  },
  { _id: false },
);

const requestSchema = new Schema<ISupportRequest>(
  {
    customerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    title: { type: String, required: true, trim: true, maxlength: 120 },
    category: { type: String, required: true },
    vehicle: {
      make: { type: String, required: true },
      model: { type: String, required: true, trim: true, maxlength: 60 },
      year: { type: Number, required: true },
      engine: { type: String, trim: true, maxlength: 60 },
    },
    urgency: { type: String, enum: URGENCY_LEVELS, default: 'normal' },
    description: { type: String, required: true, trim: true, maxlength: 2000 },
    attachments: { type: [attachmentSchema], default: [] },
    status: { type: String, enum: REQUEST_STATUSES, default: 'open' },
    activeBookingId: { type: Schema.Types.ObjectId, ref: 'Booking', default: null },
    resolvedAt: Date,
    cancelledAt: Date,
    removedAt: Date,
  },
  { timestamps: true },
);

requestSchema.index({ customerId: 1, status: 1, createdAt: -1 });

export const SupportRequest = model<ISupportRequest>('SupportRequest', requestSchema);
