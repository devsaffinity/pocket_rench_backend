import { Schema, Types, model } from 'mongoose';

export const MEDIA_PURPOSES = [
  'avatar',
  'request_attachment',
  'chat',
  'verification_document',
  'certification',
  'refund_evidence',
  'feedback',
] as const;
export type MediaPurpose = (typeof MEDIA_PURPOSES)[number];

export const MEDIA_KINDS = ['image', 'video', 'audio', 'document'] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

export interface IMedia {
  _id: Types.ObjectId;
  ownerId: Types.ObjectId;
  purpose: MediaPurpose;
  kind: MediaKind;
  key: string;
  isPrivate: boolean;
  mimeType: string;
  size: number;
  originalName?: string;
  status: 'pending' | 'uploaded';
  thumbKey?: string;
  width?: number;
  height?: number;
  durationSec?: number;
  attachedTo?: { type: string; id: Types.ObjectId };
  removedAt?: Date | null;
  removedByAdminName?: string | null;
  removalReason?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const mediaSchema = new Schema<IMedia>(
  {
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    purpose: { type: String, enum: MEDIA_PURPOSES, required: true },
    kind: { type: String, enum: MEDIA_KINDS, required: true },
    key: { type: String, required: true, unique: true },
    isPrivate: { type: Boolean, default: false },
    mimeType: { type: String, required: true },
    size: { type: Number, required: true },
    originalName: String,
    status: { type: String, enum: ['pending', 'uploaded'], default: 'pending' },
    thumbKey: String,
    width: Number,
    height: Number,
    durationSec: Number,
    attachedTo: { type: { type: String }, id: Schema.Types.ObjectId },
    removedAt: { type: Date, default: null },
    removedByAdminName: { type: String, default: null },
    removalReason: { type: String, default: null },
  },
  { timestamps: true },
);

mediaSchema.index({ 'attachedTo.type': 1, 'attachedTo.id': 1 });

export const Media = model<IMedia>('Media', mediaSchema);
