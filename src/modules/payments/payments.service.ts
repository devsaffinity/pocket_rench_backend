import { Types } from 'mongoose';
import { env } from '../../config/env';
import { ApiError } from '../../utils/errors';
import { startOfMonthUtc } from '../../utils/dates';
import { toPage, skipFor } from '../../utils/pagination';
import { Booking } from '../bookings/booking.model';
import { RefundCase } from '../refunds/refund.model';
import { User } from '../users/user.model';
import { publicUserSummaries } from '../users/users.service';
import { Payment, type IPayment } from './payment.model';
import { payments } from './provider';

type Id = string | Types.ObjectId;

/** Refunds money to the customer through the provider and records it on the payment and booking. */
export async function issueRefund(input: { paymentId: Id; amountCents: number; reason: string; caseId?: Id }) {
  const payment = await Payment.findById(input.paymentId);
  if (!payment) throw ApiError.notFound('Payment not found');
  const remaining = payment.amountCents - payment.refundedCents;
  const amount = Math.min(input.amountCents, remaining);
  if (amount <= 0) return { refundedCents: 0 };
  if (!['paid', 'partially_refunded'].includes(payment.status))
    throw ApiError.conflict('This payment cannot be refunded', 'PAYMENT_NOT_REFUNDABLE');

  const refund = await payments.refund({
    paymentIntentId: payment.providerPaymentIntentId,
    amountCents: amount,
    idempotencyKey: `refund-${payment._id}-${payment.refunds.length}-${amount}`,
    metadata: { paymentId: String(payment._id), reason: input.reason, ...(input.caseId ? { caseId: String(input.caseId) } : {}) },
  });

  payment.refunds.push({
    providerRefundId: refund.id,
    amountCents: amount,
    reason: input.reason,
    createdAt: new Date(),
    caseId: input.caseId ? new Types.ObjectId(String(input.caseId)) : undefined,
  });
  payment.refundedCents += amount;
  payment.status = payment.refundedCents >= payment.amountCents ? 'refunded' : 'partially_refunded';
  await payment.save();

  await Booking.updateOne(
    { _id: payment.bookingId },
    { refundedCents: payment.refundedCents, refundStatus: payment.status === 'refunded' ? 'full' : 'partial' },
  );
  return { refundedCents: amount, providerRefundId: refund.id };
}

// ─── Payment history & receipts ────────────────────────────────

const SHORT_SERVICE: Record<string, string> = {
  standard: 'Standard',
  urgent: 'Urgent',
  video: 'Consultation',
  on_site: 'On-Site',
};

function methodLabel(m?: IPayment['method']) {
  if (!m) return null;
  if (m.type === 'apple_pay') return 'Apple Pay';
  if (m.type === 'bank') return 'Bank transfer';
  if (m.brand && m.last4) return `${m.brand[0]!.toUpperCase()}${m.brand.slice(1)} •••• ${m.last4}`;
  return m.type;
}

type DisplayStatus = 'paid' | 'pending' | 'failed' | 'under_review' | 'refunded' | 'partially_refunded';

function displayStatus(p: IPayment, openCase: boolean): DisplayStatus {
  if (openCase) return 'under_review';
  if (p.status === 'refunded') return 'refunded';
  if (p.status === 'partially_refunded') return 'partially_refunded';
  if (p.status === 'failed') return 'failed';
  if (p.status === 'processing' || p.status === 'requires_payment') return 'pending';
  return 'paid';
}

const VISIBLE_STATUSES = ['processing', 'paid', 'failed', 'refunded', 'partially_refunded'];

export async function listPayments(customerId: string, tab: 'all' | 'payments' | 'refunds', page: number, limit: number) {
  const openCases = await RefundCase.find({ customerId, status: 'under_review' }).select('paymentId').lean();
  const openSet = new Set(openCases.map((c) => String(c.paymentId)));

  const filter: Record<string, unknown> = { customerId, status: { $in: VISIBLE_STATUSES } };
  if (tab === 'refunds')
    filter.$or = [{ refundedCents: { $gt: 0 } }, { _id: { $in: openCases.map((c) => c.paymentId) } }];
  if (tab === 'payments') filter.refundedCents = 0;

  const [items, total, summary] = await Promise.all([
    Payment.find(filter).sort({ createdAt: -1 }).skip(skipFor(page, limit)).limit(limit).lean(),
    Payment.countDocuments(filter),
    monthSummary(customerId),
  ]);
  const people = await publicUserSummaries(items.map((p) => p.mechanicId));
  const bookings = await Booking.find({ _id: { $in: items.map((p) => p.bookingId) } }).select('service').lean();
  const bookingById = new Map(bookings.map((b) => [String(b._id), b]));

  const rows = items.map((p) => {
    const booking = bookingById.get(String(p.bookingId));
    const date = p.paidAt ?? p.createdAt;
    return {
      id: String(p._id),
      title: `${SHORT_SERVICE[booking?.service.kind ?? ''] ?? booking?.service.name ?? 'Service'} · ${people.get(String(p.mechanicId))?.fullName ?? ''}`,
      amountCents: p.amountCents,
      refundedCents: p.refundedCents,
      status: displayStatus(p, openSet.has(String(p._id))),
      method: methodLabel(p.method),
      date,
      month: date.toISOString().slice(0, 7),
      receiptNo: p.receiptNo ?? null,
    };
  });
  return { summary, ...toPage(rows, total, page, limit) };
}

async function monthSummary(customerId: string) {
  const since = startOfMonthUtc();
  const [agg] = await Payment.aggregate<{ spent: number; refunded: number }>([
    {
      $match: {
        customerId: new Types.ObjectId(customerId),
        status: { $in: ['paid', 'refunded', 'partially_refunded'] },
        paidAt: { $gte: since },
      },
    },
    { $group: { _id: null, spent: { $sum: '$amountCents' }, refunded: { $sum: '$refundedCents' } } },
  ]);
  return {
    month: since.toISOString().slice(0, 7),
    spentCents: agg?.spent ?? 0,
    refundedCents: agg?.refunded ?? 0,
  };
}

export async function getReceipt(customerId: string, paymentId: string) {
  const payment = await Payment.findOne({ _id: paymentId, customerId }).lean();
  if (!payment) throw ApiError.notFound('Payment not found');
  const booking = await Booking.findById(payment.bookingId).populate<{ requestId: { title: string } }>('requestId', 'title').lean();
  const people = await publicUserSummaries([payment.mechanicId]);
  const latestCase = await RefundCase.findOne({ paymentId: payment._id }).sort({ createdAt: -1 }).lean();
  const openCase = latestCase?.status === 'under_review';
  const lastRefund = payment.refunds[payment.refunds.length - 1];

  return {
    id: String(payment._id),
    receiptNo: payment.receiptNo ?? null,
    status: displayStatus(payment, openCase),
    amountCents: payment.amountCents,
    paidAt: payment.paidAt ?? null,
    method: methodLabel(payment.method),
    expert: people.get(String(payment.mechanicId)) ?? null,
    service: booking?.service.name ?? null,
    request: booking?.requestId ? { id: String((booking.requestId as unknown as { _id: Types.ObjectId })._id), title: booking.requestId.title } : null,
    bookingId: String(payment.bookingId),
    breakdown: booking
      ? {
          servicePriceCents: booking.pricing.priceCents,
          offer: booking.offer?.title ? { title: booking.offer.title, discountCents: booking.pricing.discountCents } : null,
          serviceFeePercent: booking.pricing.serviceFeePercent,
          serviceFeeCents: booking.pricing.serviceFeeCents,
          totalCents: booking.pricing.totalCents,
        }
      : null,
    refunds: payment.refunds.map((r) => ({ amountCents: r.amountCents, createdAt: r.createdAt, reason: r.reason })),
    refundedCents: payment.refundedCents,
    netChargedCents: payment.amountCents - payment.refundedCents,
    refundNotice: lastRefund
      ? `${(lastRefund.amountCents / 100).toFixed(2)} USD was refunded to ${methodLabel(payment.method) ?? 'your payment method'}. It can take 5–10 business days to show on your statement.`
      : null,
    refundCase: latestCase ? { id: String(latestCase._id), caseNo: latestCase.caseNo, status: latestCase.status } : null,
    canRequestRefund:
      ['paid', 'partially_refunded'].includes(payment.status) &&
      !openCase &&
      Boolean(booking && ['active', 'resolved'].includes(booking.status)),
  };
}

// ─── Saved payment methods ─────────────────────────────────────

export async function ensureProviderCustomer(userId: string) {
  const user = await User.findById(userId);
  if (!user) throw ApiError.notFound('User not found');
  const customerId = await payments.ensureCustomer({
    id: String(user._id),
    email: user.email,
    fullName: user.fullName,
    stripeCustomerId: user.stripeCustomerId,
  });
  if (user.stripeCustomerId !== customerId) {
    user.stripeCustomerId = customerId;
    await user.save();
  }
  return customerId;
}

export async function paymentSheetConfig(customerId: string) {
  return {
    provider: payments.name,
    publishableKey: env.STRIPE_PUBLISHABLE_KEY ?? null,
    customerId,
    ephemeralKey: await payments.createEphemeralKey(customerId),
    merchantDisplayName: 'Pocket Wrench',
    applePayMerchantId: env.APPLE_MERCHANT_ID ?? null,
    merchantCountryCode: 'US',
  };
}

export async function listPaymentMethods(userId: string) {
  const customerId = await ensureProviderCustomer(userId);
  const { cards, defaultId } = await payments.listCards(customerId);
  const now = new Date();
  return cards.map((c) => ({
    id: c.id,
    brand: c.brand,
    last4: c.last4,
    expMonth: c.expMonth,
    expYear: c.expYear,
    expired: c.expYear < now.getUTCFullYear() || (c.expYear === now.getUTCFullYear() && c.expMonth < now.getUTCMonth() + 1),
    isDefault: c.id === defaultId,
    wallet: c.wallet ?? null,
  }));
}

export async function createSetupIntent(userId: string) {
  const customerId = await ensureProviderCustomer(userId);
  const { clientSecret } = await payments.createSetupIntent(customerId);
  return { setupIntentClientSecret: clientSecret, ...(await paymentSheetConfig(customerId)) };
}

export async function setDefaultPaymentMethod(userId: string, paymentMethodId: string) {
  await payments.setDefaultCard(await ensureProviderCustomer(userId), paymentMethodId);
  return listPaymentMethods(userId);
}

export async function removePaymentMethod(userId: string, paymentMethodId: string) {
  await payments.detachCard(await ensureProviderCustomer(userId), paymentMethodId);
  return listPaymentMethods(userId);
}
