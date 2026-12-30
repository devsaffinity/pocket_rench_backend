import { Schema, Types, model } from 'mongoose';

/** Mirror of Stripe payouts from the mechanic's connected account to their bank / debit card. */
export const PAYOUT_RECORD_STATUSES = ['pending', 'in_transit', 'paid', 'failed', 'canceled'] as const;
export type PayoutRecordStatus = (typeof PAYOUT_RECORD_STATUSES)[number];

export interface IPayout {
  _id: Types.ObjectId;
  mechanicId: Types.ObjectId;
  stripeAccountId: string;
  providerPayoutId: string;
  amountCents: number;
  currency: string;
  status: PayoutRecordStatus;
  method: 'standard' | 'instant';
  arrivalDate?: Date;
  failureCode?: string;
  failureMessage?: string;
  destination?: { bankName?: string; last4?: string; type?: string };
  createdAt: Date;
  updatedAt: Date;
}

const payoutSchema = new Schema<IPayout>(
  {
    mechanicId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    stripeAccountId: { type: String, required: true },
    providerPayoutId: { type: String, required: true, unique: true },
    amountCents: { type: Number, required: true },
    currency: { type: String, default: 'usd' },
    status: { type: String, enum: PAYOUT_RECORD_STATUSES, required: true },
    method: { type: String, enum: ['standard', 'instant'], default: 'standard' },
    arrivalDate: Date,
    failureCode: String,
    failureMessage: String,
    destination: { bankName: String, last4: String, type: { type: String } },
  },
  { timestamps: true },
);

payoutSchema.index({ mechanicId: 1, createdAt: -1 });

export const Payout = model<IPayout>('Payout', payoutSchema);
