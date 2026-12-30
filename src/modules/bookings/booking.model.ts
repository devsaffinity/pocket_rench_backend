import { Schema, Types, model } from 'mongoose';
import type { PriceBreakdown } from '../../utils/money';
import type { ServiceKind } from '../mechanics/service.model';

/**
 * A booking = one customer request sent to one mechanic for one paid service.
 *
 * pending_payment → awaiting_mechanic (paid; mechanic must accept before respondBy)
 *   → active (accepted) → resolved (customer marked it resolved, or auto-resolved)
 *   → declined / expired / cancelled  (customer automatically refunded in full)
 */
export const BOOKING_STATUSES = [
  'pending_payment',
  'awaiting_mechanic',
  'active',
  'resolved',
  'declined',
  'expired',
  'cancelled',
] as const;
export type BookingStatus = (typeof BOOKING_STATUSES)[number];

export const OPEN_BOOKING_STATUSES: BookingStatus[] = ['awaiting_mechanic', 'active'];
export const PAID_BOOKING_STATUSES: BookingStatus[] = ['awaiting_mechanic', 'active', 'resolved'];

export interface IBooking {
  _id: Types.ObjectId;
  requestId: Types.ObjectId;
  customerId: Types.ObjectId;
  mechanicId: Types.ObjectId;
  serviceId: Types.ObjectId;
  service: { kind: ServiceKind; name: string; description?: string; replyWithinHours: number };
  offerId?: Types.ObjectId;
  offer?: { title: string; type: string };
  pricing: PriceBreakdown;
  status: BookingStatus;
  paymentId?: Types.ObjectId;
  conversationId?: Types.ObjectId;
  paidAt?: Date;
  respondBy?: Date;
  acceptedAt?: Date;
  declinedAt?: Date;
  declineReason?: string;
  expiredAt?: Date;
  cancelledAt?: Date;
  resolvedAt?: Date;
  resolvedBy?: 'customer' | 'auto' | 'admin';
  /** Auto-resolve deadline for accepted bookings the customer never closes. */
  autoResolveAt?: Date;
  refundStatus: 'none' | 'pending' | 'partial' | 'full';
  refundedCents: number;
  createdAt: Date;
  updatedAt: Date;
}

const bookingSchema = new Schema<IBooking>(
  {
    requestId: { type: Schema.Types.ObjectId, ref: 'SupportRequest', required: true, index: true },
    customerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    mechanicId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    serviceId: { type: Schema.Types.ObjectId, ref: 'Service', required: true },
    service: {
      kind: { type: String, required: true },
      name: { type: String, required: true },
      description: String,
      replyWithinHours: { type: Number, required: true },
    },
    offerId: { type: Schema.Types.ObjectId, ref: 'Offer' },
    offer: { title: String, type: { type: String } },
    pricing: {
      priceCents: Number,
      discountCents: Number,
      subtotalCents: Number,
      serviceFeePercent: Number,
      serviceFeeCents: Number,
      totalCents: Number,
      commissionPercent: Number,
      commissionCents: Number,
      mechanicNetCents: Number,
      currency: { type: String, default: 'usd' },
    },
    status: { type: String, enum: BOOKING_STATUSES, default: 'pending_payment' },
    paymentId: { type: Schema.Types.ObjectId, ref: 'Payment' },
    conversationId: { type: Schema.Types.ObjectId, ref: 'Conversation' },
    paidAt: Date,
    respondBy: Date,
    acceptedAt: Date,
    declinedAt: Date,
    declineReason: String,
    expiredAt: Date,
    cancelledAt: Date,
    resolvedAt: Date,
    resolvedBy: { type: String, enum: ['customer', 'auto', 'admin'] },
    autoResolveAt: Date,
    refundStatus: { type: String, enum: ['none', 'pending', 'partial', 'full'], default: 'none' },
    refundedCents: { type: Number, default: 0 },
  },
  { timestamps: true },
);

bookingSchema.index({ customerId: 1, status: 1, createdAt: -1 });
bookingSchema.index({ mechanicId: 1, status: 1, createdAt: -1 });
bookingSchema.index({ status: 1, respondBy: 1 });
bookingSchema.index({ status: 1, autoResolveAt: 1 });

export const Booking = model<IBooking>('Booking', bookingSchema);
