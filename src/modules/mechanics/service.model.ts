import { Schema, Types, model } from 'mongoose';

/** Pricing tiers a mechanic sells ("Standard Question $100", "Urgent Question $150", …). */
export const SERVICE_KINDS = ['standard', 'urgent', 'video', 'on_site', 'custom'] as const;
export type ServiceKind = (typeof SERVICE_KINDS)[number];

export const DEFAULT_SERVICES: Record<
  Exclude<ServiceKind, 'custom'>,
  { name: string; description: string; replyWithinHours: number }
> = {
  standard: { name: 'Standard Question', description: 'Basic diagnostic question or advice', replyWithinHours: 48 },
  urgent: { name: 'Urgent Question', description: 'Priority response within 1 hour', replyWithinHours: 1 },
  video: { name: 'Video Consultation', description: '30-minute live video call', replyWithinHours: 24 },
  on_site: { name: 'On-Site Visit', description: 'In-person inspection at your location', replyWithinHours: 24 },
};

export interface IService {
  _id: Types.ObjectId;
  mechanicId: Types.ObjectId;
  kind: ServiceKind;
  name: string;
  description?: string;
  priceCents: number;
  /** The mechanic must accept within this time or the customer is refunded automatically. */
  replyWithinHours: number;
  isActive: boolean;
  showOnProfile: boolean;
  sortOrder: number;
  createdAt: Date;
  updatedAt: Date;
}

const serviceSchema = new Schema<IService>(
  {
    mechanicId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    kind: { type: String, enum: SERVICE_KINDS, required: true },
    name: { type: String, required: true, trim: true, maxlength: 60 },
    description: { type: String, trim: true, maxlength: 200 },
    priceCents: { type: Number, required: true, min: 0 },
    replyWithinHours: { type: Number, required: true, min: 1, max: 168 },
    isActive: { type: Boolean, default: true },
    showOnProfile: { type: Boolean, default: true },
    sortOrder: { type: Number, default: 0 },
  },
  { timestamps: true },
);

export const Service = model<IService>('Service', serviceSchema);
