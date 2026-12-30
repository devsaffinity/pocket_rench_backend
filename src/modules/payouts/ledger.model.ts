import { Schema, Types, model } from 'mongoose';

/**
 * Mechanic earnings, one entry per resolved booking.
 *
 * pending      resolved, waiting PAYOUT_RELEASE_DAYS ("Releases 3 days after a request is resolved")
 * on_hold      a refund request / chargeback is open
 * available    released but the mechanic has no working payout account yet (kept in their balance)
 * transferred  sent to the mechanic's Stripe balance; Stripe pays it out on their schedule
 * reversed     refunded to the customer
 */
export const LEDGER_STATUSES = ['pending', 'on_hold', 'available', 'transferred', 'reversed'] as const;
export type LedgerStatus = (typeof LEDGER_STATUSES)[number];

export interface ILedgerEntry {
  _id: Types.ObjectId;
  mechanicId: Types.ObjectId;
  bookingId: Types.ObjectId;
  /** Net amount owed to the mechanic for this booking (after commission and any partial refund). */
  amountCents: number;
  originalAmountCents: number;
  status: LedgerStatus;
  /** Status to go back to when a hold is lifted. */
  statusBeforeHold?: LedgerStatus;
  releaseAt: Date;
  releasedAt?: Date;
  transferId?: string;
  transferredAt?: Date;
  reversedCents: number;
  description: string;
  createdAt: Date;
  updatedAt: Date;
}

const ledgerSchema = new Schema<ILedgerEntry>(
  {
    mechanicId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    bookingId: { type: Schema.Types.ObjectId, ref: 'Booking', required: true, unique: true },
    amountCents: { type: Number, required: true },
    originalAmountCents: { type: Number, required: true },
    status: { type: String, enum: LEDGER_STATUSES, default: 'pending' },
    statusBeforeHold: { type: String, enum: LEDGER_STATUSES },
    releaseAt: { type: Date, required: true },
    releasedAt: Date,
    transferId: String,
    transferredAt: Date,
    reversedCents: { type: Number, default: 0 },
    description: { type: String, required: true },
  },
  { timestamps: true },
);

ledgerSchema.index({ mechanicId: 1, createdAt: -1 });
ledgerSchema.index({ status: 1, releaseAt: 1 });

export const LedgerEntry = model<ILedgerEntry>('LedgerEntry', ledgerSchema);
