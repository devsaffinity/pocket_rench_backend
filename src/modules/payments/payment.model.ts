import { Schema, Types, model } from 'mongoose';

export const PAYMENT_STATUSES = [
  'requires_payment',
  'processing',
  'paid',
  'failed',
  'cancelled',
  'refunded',
  'partially_refunded',
] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export interface IPayment {
  _id: Types.ObjectId;
  bookingId: Types.ObjectId;
  customerId: Types.ObjectId;
  mechanicId: Types.ObjectId;
  provider: 'stripe' | 'mock';
  providerPaymentIntentId: string;
  providerChargeId?: string;
  amountCents: number;
  currency: string;
  status: PaymentStatus;
  method?: { type: string; brand?: string; last4?: string; wallet?: string };
  description: string;
  receiptNo?: string;
  paidAt?: Date;
  failureCode?: string;
  failureMessage?: string;
  refundedCents: number;
  refunds: { providerRefundId: string; amountCents: number; reason: string; createdAt: Date; caseId?: Types.ObjectId }[];
  /** Card chargeback opened with the bank (separate from in-app refund requests). */
  chargebackStatus?: string;
  createdAt: Date;
  updatedAt: Date;
}

const paymentSchema = new Schema<IPayment>(
  {
    bookingId: { type: Schema.Types.ObjectId, ref: 'Booking', required: true, index: true },
    customerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    mechanicId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    provider: { type: String, enum: ['stripe', 'mock'], required: true },
    providerPaymentIntentId: { type: String, required: true, unique: true },
    providerChargeId: String,
    amountCents: { type: Number, required: true },
    currency: { type: String, default: 'usd' },
    status: { type: String, enum: PAYMENT_STATUSES, default: 'requires_payment' },
    method: { type: { type: String }, brand: String, last4: String, wallet: String },
    description: { type: String, required: true },
    receiptNo: { type: String, unique: true, sparse: true },
    paidAt: Date,
    failureCode: String,
    failureMessage: String,
    refundedCents: { type: Number, default: 0 },
    refunds: [
      {
        _id: false,
        providerRefundId: String,
        amountCents: Number,
        reason: String,
        createdAt: Date,
        caseId: { type: Schema.Types.ObjectId, ref: 'RefundCase' },
      },
    ],
    chargebackStatus: String,
  },
  { timestamps: true },
);

paymentSchema.index({ customerId: 1, createdAt: -1 });

export const Payment = model<IPayment>('Payment', paymentSchema);

/** Stripe webhook events already processed (idempotency). */
const webhookEventSchema = new Schema({
  _id: { type: String, required: true },
  type: String,
  receivedAt: { type: Date, default: () => new Date(), expires: 60 * 60 * 24 * 30 },
});
export const WebhookEvent = model('WebhookEvent', webhookEventSchema);
