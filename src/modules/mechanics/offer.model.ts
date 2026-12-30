import { Schema, Types, model } from 'mongoose';

export const OFFER_TYPES = ['percent', 'fixed', 'bundle'] as const;
export type OfferType = (typeof OFFER_TYPES)[number];

export interface IOffer {
  _id: Types.ObjectId;
  mechanicId: Types.ObjectId;
  type: OfferType;
  /** Shown to customers, max 40 chars ("20% off your first question"). */
  title: string;
  percentOff?: number;
  amountOffCents?: number;
  /** Bundle offers. Waiting on the client's answer, so they cannot be created yet. */
  bundle?: { quantity: number; priceCents: number };
  serviceIds: Types.ObjectId[];
  audience: 'new_customers' | 'everyone';
  /** null = unlimited */
  usageLimit?: number | null;
  usedCount: number;
  startsAt: Date;
  endsAt?: Date | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const offerSchema = new Schema<IOffer>(
  {
    mechanicId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    type: { type: String, enum: OFFER_TYPES, required: true },
    title: { type: String, required: true, trim: true, maxlength: 40 },
    percentOff: { type: Number, min: 1, max: 100 },
    amountOffCents: { type: Number, min: 1 },
    bundle: { quantity: Number, priceCents: Number },
    serviceIds: [{ type: Schema.Types.ObjectId, ref: 'Service' }],
    audience: { type: String, enum: ['new_customers', 'everyone'], default: 'everyone' },
    usageLimit: { type: Number, default: null },
    usedCount: { type: Number, default: 0 },
    startsAt: { type: Date, required: true },
    endsAt: { type: Date, default: null },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true },
);

export const Offer = model<IOffer>('Offer', offerSchema);

export type OfferStatus = 'active' | 'scheduled' | 'ended' | 'paused';

export function offerStatus(offer: IOffer, now = new Date()): OfferStatus {
  if (!offer.isActive) return 'paused';
  if (offer.endsAt && offer.endsAt <= now) return 'ended';
  if (offer.usageLimit != null && offer.usedCount >= offer.usageLimit) return 'ended';
  if (offer.startsAt > now) return 'scheduled';
  return 'active';
}

export function offerDiscountCents(offer: IOffer, priceCents: number): number {
  if (offer.type === 'percent') return Math.round((priceCents * (offer.percentOff ?? 0)) / 100);
  if (offer.type === 'fixed') return Math.min(offer.amountOffCents ?? 0, priceCents);
  return 0;
}
