import { Types } from 'mongoose';
import { logger } from '../../config/logger';
import type { AuthUser } from '../../core/types';
import { emitToUser } from '../../realtime/emitter';
import { addDays, addHours } from '../../utils/dates';
import { ApiError } from '../../utils/errors';
import { calculatePrice, formatUsd } from '../../utils/money';
import { toPage, skipFor } from '../../utils/pagination';
import { catalogNameMap } from '../catalog/catalog.service';
import { Conversation } from '../chat/chat.model';
import { openConversation, postSystemMessage } from '../chat/chat.service';
import { isServiceKindBookable } from '../mechanics/listing';
import { MechanicProfile } from '../mechanics/mechanic.model';
import { Offer } from '../mechanics/offer.model';
import { bestOfferFor, offerBadge } from '../mechanics/pricing.service';
import { Service } from '../mechanics/service.model';
import { notify } from '../notifications/notifications.service';
import { nextReceiptNo } from '../system/counter.model';
import { Payment } from '../payments/payment.model';
import { ensureProviderCustomer, issueRefund, paymentSheetConfig } from '../payments/payments.service';
import { payments } from '../payments/provider';
import { createEarning } from '../payouts/ledger.service';
import { SupportRequest } from '../requests/request.model';
import { Review } from '../reviews/review.model';
import { getSettings } from '../system/settings.service';
import { publicUserSummaries } from '../users/users.service';
import { Booking, type BookingStatus, type IBooking } from './booking.model';

type Id = string | Types.ObjectId;

// ─── Serialization ─────────────────────────────────────────────

export async function serializeBookings(bookings: IBooking[], viewerId: string) {
  if (!bookings.length) return [];
  const [people, requests, paymentsList, convs, reviews, categories, brands] = await Promise.all([
    publicUserSummaries(bookings.flatMap((b) => [b.customerId, b.mechanicId])),
    SupportRequest.find({ _id: { $in: bookings.map((b) => b.requestId) } }).lean(),
    Payment.find({ _id: { $in: bookings.map((b) => b.paymentId).filter((id): id is Types.ObjectId => Boolean(id)) } })
      .select('status receiptNo')
      .lean(),
    Conversation.find({ _id: { $in: bookings.map((b) => b.conversationId).filter((id): id is Types.ObjectId => Boolean(id)) } })
      .select('lastMessage unreadCustomer unreadMechanic customerId')
      .lean(),
    Review.find({ bookingId: { $in: bookings.map((b) => b._id) } }).lean(),
    catalogNameMap('specialty'),
    catalogNameMap('brand'),
  ]);
  const requestById = new Map(requests.map((r) => [String(r._id), r]));
  const paymentById = new Map(paymentsList.map((p) => [String(p._id), p]));
  const convById = new Map(convs.map((c) => [String(c._id), c]));
  const reviewByBooking = new Map(reviews.map((r) => [String(r.bookingId), r]));

  return bookings.map((b) => {
    const req = requestById.get(String(b.requestId));
    const payment = b.paymentId ? paymentById.get(String(b.paymentId)) : undefined;
    const conv = b.conversationId ? convById.get(String(b.conversationId)) : undefined;
    const review = reviewByBooking.get(String(b._id));
    const isCustomer = String(b.customerId) === viewerId;
    const make = req ? (brands.get(req.vehicle.make) ?? req.vehicle.make) : '';
    return {
      id: String(b._id),
      status: b.status,
      service: { id: String(b.serviceId), ...b.service },
      offer: b.offer?.title ? b.offer : null,
      pricing: b.pricing,
      request: req
        ? {
            id: String(req._id),
            title: req.title,
            category: { slug: req.category, name: categories.get(req.category) ?? req.category },
            vehicle: `${req.vehicle.year} ${make} ${req.vehicle.model}`,
            urgency: req.urgency,
            status: req.status,
          }
        : null,
      customer: people.get(String(b.customerId)) ?? null,
      mechanic: people.get(String(b.mechanicId)) ?? null,
      conversation: conv
        ? {
            id: String(conv._id),
            lastMessage: conv.lastMessage?.createdAt ? { text: conv.lastMessage.text, createdAt: conv.lastMessage.createdAt } : null,
            unreadCount: isCustomer ? conv.unreadCustomer : conv.unreadMechanic,
          }
        : null,
      payment: payment ? { id: String(payment._id), status: payment.status, receiptNo: payment.receiptNo ?? null } : null,
      review: review ? { helpful: review.helpful, rating: review.rating ?? null } : null,
      respondBy: b.respondBy ?? null,
      paidAt: b.paidAt ?? null,
      acceptedAt: b.acceptedAt ?? null,
      resolvedAt: b.resolvedAt ?? null,
      declineReason: b.declineReason ?? null,
      refundStatus: b.refundStatus,
      refundedCents: b.refundedCents,
      createdAt: b.createdAt,
    };
  });
}

const serializeOne = async (b: IBooking, viewerId: string) => (await serializeBookings([b], viewerId))[0]!;

// ─── Quote & checkout ──────────────────────────────────────────

async function loadBookable(mechanicId: string, serviceId: string, customerId: string) {
  if (mechanicId === customerId) throw ApiError.badRequest('You cannot book yourself');
  const [profile, service, settings] = await Promise.all([
    MechanicProfile.findOne({ userId: mechanicId }).lean(),
    Service.findOne({ _id: serviceId, mechanicId }).lean(),
    getSettings(),
  ]);
  if (!profile?.isListed) throw ApiError.notFound('Mechanic not found');
  if (!service || !service.isActive || !service.showOnProfile) throw ApiError.notFound('Service not found');
  if (!isServiceKindBookable(service.kind, settings))
    throw ApiError.unprocessable(`${service.name} is coming soon`, 'FEATURE_NOT_AVAILABLE');
  return { profile, service, settings };
}

async function priceFor(customerId: string, mechanicId: string, serviceId: string, offerId?: string) {
  const { service, settings } = await loadBookable(mechanicId, serviceId, customerId);
  const best = await bestOfferFor(service, customerId, { offerId });
  if (offerId && !best) throw ApiError.unprocessable('This offer is not available for you', 'OFFER_NOT_AVAILABLE');
  const pricing = calculatePrice({
    priceCents: service.priceCents,
    discountCents: best?.discountCents ?? 0,
    serviceFeePercent: settings.serviceFeePercent,
    commissionPercent: settings.commissionPercent,
  });
  return { service, best, pricing };
}

export async function quote(customerId: string, input: { mechanicId: string; serviceId: string; offerId?: string }) {
  const { service, best, pricing } = await priceFor(customerId, input.mechanicId, input.serviceId, input.offerId);
  const mechanic = (await publicUserSummaries([input.mechanicId])).get(input.mechanicId);
  return {
    mechanic,
    service: { id: String(service._id), kind: service.kind, name: service.name, replyWithinHours: service.replyWithinHours },
    offer: best ? { id: String(best.offer._id), title: best.offer.title, badge: offerBadge(best.offer) } : null,
    pricing: {
      servicePriceCents: pricing.priceCents,
      discountCents: pricing.discountCents,
      serviceFeePercent: pricing.serviceFeePercent,
      serviceFeeCents: pricing.serviceFeeCents,
      totalCents: pricing.totalCents,
      currency: pricing.currency,
    },
  };
}

export async function createBooking(
  customerId: string,
  input: { mechanicId: string; serviceId: string; requestId: string; offerId?: string },
) {
  const request = await SupportRequest.findOne({ _id: input.requestId, customerId, removedAt: null });
  if (!request) throw ApiError.notFound('Request not found');
  if (request.status !== 'open' || request.activeBookingId)
    throw ApiError.conflict(
      request.status === 'in_progress' ? 'A mechanic is already working on this request' : 'This request is closed',
      'REQUEST_NOT_OPEN',
    );

  const { service, best, pricing } = await priceFor(customerId, input.mechanicId, input.serviceId, input.offerId);
  if (pricing.totalCents < 50) throw ApiError.unprocessable('The total is too small to charge', 'AMOUNT_TOO_SMALL');

  // Abandoned checkouts for this request are replaced by the new one.
  const stale = await Booking.find({ requestId: request._id, status: 'pending_payment' }).lean();
  for (const b of stale) await cancelPendingPayment(b);

  const booking = await Booking.create({
    requestId: request._id,
    customerId,
    mechanicId: input.mechanicId,
    serviceId: service._id,
    service: {
      kind: service.kind,
      name: service.name,
      description: service.description,
      replyWithinHours: service.replyWithinHours,
    },
    offerId: best?.offer._id,
    offer: best ? { title: best.offer.title, type: best.offer.type } : undefined,
    pricing,
  });

  const mechanic = (await publicUserSummaries([input.mechanicId])).get(input.mechanicId);
  const providerCustomerId = await ensureProviderCustomer(customerId);
  const intent = await payments.createPaymentIntent({
    amountCents: pricing.totalCents,
    customerId: providerCustomerId,
    description: `${service.name} · ${mechanic?.fullName ?? 'Mechanic'}`,
    metadata: { bookingId: String(booking._id), requestId: String(request._id), customerUserId: customerId },
    transferGroup: `booking_${booking._id}`,
    idempotencyKey: `booking-${booking._id}`,
  });
  const payment = await Payment.create({
    bookingId: booking._id,
    customerId,
    mechanicId: input.mechanicId,
    provider: payments.name,
    providerPaymentIntentId: intent.id,
    amountCents: pricing.totalCents,
    description: `${service.name} · ${mechanic?.fullName ?? 'Mechanic'}`,
  });
  booking.paymentId = payment._id;
  await booking.save();

  return {
    booking: await serializeOne(booking.toObject(), customerId),
    payment: {
      id: String(payment._id),
      paymentIntentClientSecret: intent.clientSecret,
      ...(await paymentSheetConfig(providerCustomerId)),
    },
  };
}

async function cancelPendingPayment(b: IBooking) {
  const updated = await Booking.findOneAndUpdate(
    { _id: b._id, status: 'pending_payment' },
    { status: 'cancelled', cancelledAt: new Date() },
  );
  if (!updated) return;
  const payment = await Payment.findOne({ bookingId: b._id });
  if (payment && ['requires_payment', 'processing'].includes(payment.status)) {
    await payments.cancelPaymentIntent(payment.providerPaymentIntentId);
    payment.status = 'cancelled';
    await payment.save();
  }
}

// ─── Payment results (webhooks / mock) ─────────────────────────

export async function onPaymentProcessing(paymentIntentId: string) {
  await Payment.updateOne({ providerPaymentIntentId: paymentIntentId, status: 'requires_payment' }, { status: 'processing' });
}

export async function onPaymentFailed(paymentIntentId: string, failure: { code?: string; message?: string }) {
  const payment = await Payment.findOneAndUpdate(
    { providerPaymentIntentId: paymentIntentId, status: { $in: ['requires_payment', 'processing'] } },
    { status: 'failed', failureCode: failure.code, failureMessage: failure.message },
    { returnDocument: 'after' },
  ).lean();
  if (payment) emitToUser(payment.customerId, 'payment:updated', { paymentId: String(payment._id), status: 'failed' });
}

/** Payment confirmed → booking goes to the mechanic, chat opens, mechanic is notified. Idempotent. */
export async function onPaymentSucceeded(paymentIntentId: string) {
  const payment = await Payment.findOne({ providerPaymentIntentId: paymentIntentId });
  if (!payment) {
    logger.warn({ paymentIntentId }, 'payment_intent.succeeded for unknown payment');
    return;
  }
  if (['paid', 'refunded', 'partially_refunded'].includes(payment.status)) return;

  const details = await payments.getPaymentDetails(paymentIntentId);
  payment.status = 'paid';
  payment.paidAt = new Date();
  payment.providerChargeId = details.chargeId;
  payment.method = details.method;
  payment.receiptNo = payment.receiptNo ?? (await nextReceiptNo(payment.paidAt));
  await payment.save();

  const booking = await Booking.findOne({ _id: payment.bookingId });
  if (!booking) return;

  // The customer paid for a checkout that was replaced, or the request got another booking meanwhile → refund.
  const requestClaimed =
    booking.status === 'pending_payment' &&
    (await SupportRequest.findOneAndUpdate(
      { _id: booking.requestId, status: 'open', activeBookingId: null },
      { status: 'in_progress', activeBookingId: booking._id },
    ));
  if (!requestClaimed) {
    logger.warn({ bookingId: String(booking._id) }, 'Paid booking no longer valid; refunding');
    await issueRefund({ paymentId: payment._id, amountCents: payment.amountCents, reason: 'booking_superseded' });
    if (booking.status === 'pending_payment') {
      booking.status = 'cancelled';
      booking.cancelledAt = new Date();
      await booking.save();
    }
    return;
  }

  const now = new Date();
  const conv = await openConversation({
    customerId: booking.customerId,
    mechanicId: booking.mechanicId,
    requestId: booking.requestId,
    bookingId: booking._id,
  });
  booking.status = 'awaiting_mechanic';
  booking.paidAt = now;
  booking.respondBy = addHours(now, booking.service.replyWithinHours);
  booking.conversationId = conv._id;
  await booking.save();

  if (booking.offerId) await Offer.updateOne({ _id: booking.offerId }, { $inc: { usedCount: 1 } });

  const [people, request] = await Promise.all([
    publicUserSummaries([booking.customerId, booking.mechanicId]),
    SupportRequest.findById(booking.requestId).lean(),
  ]);
  const customer = people.get(String(booking.customerId));
  const mechanic = people.get(String(booking.mechanicId));
  await postSystemMessage(
    conv._id,
    'booking_paid',
    `${customer?.fullName ?? 'The customer'} booked a ${booking.service.name}. ${mechanic?.fullName ?? 'The mechanic'} has until ${booking.respondBy.toISOString()} to accept.`,
  );
  await notify(booking.mechanicId, 'booking_request', {
    title: `New ${booking.service.name}`,
    body: `${request?.title ?? 'New request'}. Accept within ${booking.service.replyWithinHours}h.`,
    data: { bookingId: booking._id, requestId: booking.requestId, conversationId: conv._id },
  });
  await notify(booking.customerId, 'payment_succeeded', {
    title: 'Payment successful',
    body: `${formatUsd(payment.amountCents)} is held safely until your request is resolved.`,
    data: { bookingId: booking._id, paymentId: payment._id, conversationId: conv._id },
  });
  emitToUser(booking.customerId, 'payment:updated', { paymentId: String(payment._id), status: 'paid' });
}

// ─── Mechanic responds ─────────────────────────────────────────

async function reopenRequest(booking: IBooking) {
  await SupportRequest.updateOne(
    { _id: booking.requestId, activeBookingId: booking._id },
    { status: 'open', activeBookingId: null },
  );
}

async function refundInFull(booking: IBooking, reason: string) {
  if (!booking.paymentId) return;
  try {
    await issueRefund({ paymentId: booking.paymentId, amountCents: booking.pricing.totalCents, reason });
  } catch (err) {
    logger.error({ err, bookingId: String(booking._id) }, 'Automatic refund failed');
    throw err;
  }
}

export async function acceptBooking(mechanicId: string, bookingId: string) {
  const booking = await Booking.findOneAndUpdate(
    { _id: bookingId, mechanicId, status: 'awaiting_mechanic', respondBy: { $gt: new Date() } },
    { status: 'active', acceptedAt: new Date(), autoResolveAt: addDays(new Date(), (await getSettings()).autoResolveDays) },
    { returnDocument: 'after' },
  ).lean();
  if (!booking) throw await transitionError(bookingId, mechanicId, 'accept');

  const mechanic = (await publicUserSummaries([mechanicId])).get(mechanicId);
  if (booking.conversationId)
    await postSystemMessage(booking.conversationId, 'booking_accepted', `${mechanic?.fullName ?? 'The mechanic'} accepted your request.`);
  await notify(booking.customerId, 'booking_accepted', {
    title: `${mechanic?.fullName ?? 'Your mechanic'} accepted`,
    body: `Your ${booking.service.name} is now active. Say hi in the chat!`,
    data: { bookingId: booking._id, conversationId: booking.conversationId },
  });
  return serializeOne(booking, mechanicId);
}

export async function declineBooking(mechanicId: string, bookingId: string, reason?: string) {
  const booking = await Booking.findOneAndUpdate(
    { _id: bookingId, mechanicId, status: 'awaiting_mechanic' },
    { status: 'declined', declinedAt: new Date(), declineReason: reason },
    { returnDocument: 'after' },
  ).lean();
  if (!booking) throw await transitionError(bookingId, mechanicId, 'decline');

  await refundInFull(booking, 'declined_by_mechanic');
  await reopenRequest(booking);
  const mechanic = (await publicUserSummaries([mechanicId])).get(mechanicId);
  if (booking.conversationId)
    await postSystemMessage(booking.conversationId, 'booking_declined', `${mechanic?.fullName ?? 'The mechanic'} declined this request. You have been refunded in full.`);
  await notify(booking.customerId, 'booking_declined', {
    title: 'Request declined: full refund issued',
    body: `${mechanic?.fullName ?? 'The mechanic'} can't take this one. You were refunded ${formatUsd(booking.pricing.totalCents)}. Find another expert.`,
    data: { bookingId: booking._id, requestId: booking.requestId },
  });
  return serializeOne((await Booking.findById(bookingId).lean())!, mechanicId);
}

/** Customer cancels before payment, or before the mechanic accepted (full refund). */
export async function cancelBooking(customerId: string, bookingId: string) {
  const booking = await Booking.findOne({ _id: bookingId, customerId }).lean();
  if (!booking) throw ApiError.notFound('Booking not found');
  if (booking.status === 'pending_payment') {
    await cancelPendingPayment(booking);
  } else if (booking.status === 'awaiting_mechanic') {
    const updated = await Booking.findOneAndUpdate(
      { _id: bookingId, status: 'awaiting_mechanic' },
      { status: 'cancelled', cancelledAt: new Date() },
      { returnDocument: 'after' },
    ).lean();
    if (!updated) throw await transitionError(bookingId, customerId, 'cancel');
    await refundInFull(updated, 'cancelled_by_customer');
    await reopenRequest(updated);
    if (updated.conversationId)
      await postSystemMessage(updated.conversationId, 'booking_cancelled', 'The customer cancelled this request.');
    await notify(updated.mechanicId, 'booking_cancelled', {
      title: 'Request cancelled',
      body: `The customer cancelled "${updated.service.name}" before you accepted.`,
      data: { bookingId: updated._id },
    });
  } else {
    throw ApiError.conflict(
      booking.status === 'active'
        ? 'This request is in progress. Mark it resolved or request a refund instead.'
        : 'This booking can no longer be cancelled',
      'BOOKING_NOT_CANCELLABLE',
    );
  }
  return serializeOne((await Booking.findById(bookingId).lean())!, customerId);
}

/**
 * Admin moderation: cancels an unpaid, waiting or in-progress booking. Paid bookings are refunded
 * in full; both sides are told. Returns false when the booking was already finished.
 */
export async function adminCancelBooking(bookingId: string, reason: string): Promise<boolean> {
  const booking = await Booking.findById(bookingId).lean();
  if (!booking) return false;
  if (booking.status === 'pending_payment') {
    await cancelPendingPayment(booking);
    return true;
  }
  if (!['awaiting_mechanic', 'active'].includes(booking.status)) return false;
  const updated = await Booking.findOneAndUpdate(
    { _id: bookingId, status: booking.status },
    { status: 'cancelled', cancelledAt: new Date(), declineReason: reason },
    { returnDocument: 'after' },
  ).lean();
  if (!updated) return false;
  await refundInFull(updated, 'cancelled_by_admin');
  await reopenRequest(updated);
  if (updated.conversationId)
    await postSystemMessage(updated.conversationId, 'booking_cancelled', 'The Pocket Wrench team cancelled this booking. The customer was refunded in full.');
  const body = `"${updated.service.name}" was cancelled by the Pocket Wrench team.`;
  await notify(updated.customerId, 'booking_cancelled', {
    title: 'Booking cancelled: full refund issued',
    body: `${body} You were refunded ${formatUsd(updated.pricing.totalCents)}.`,
    data: { bookingId: updated._id, requestId: updated.requestId },
  });
  await notify(updated.mechanicId, 'booking_cancelled', { title: 'Booking cancelled', body, data: { bookingId: updated._id } });
  return true;
}

export async function resolveBooking(actor: AuthUser | 'auto', bookingId: string) {
  const filter: Record<string, unknown> = { _id: bookingId, status: 'active' };
  if (actor !== 'auto') filter.customerId = actor.id;
  const now = new Date();
  const booking = await Booking.findOneAndUpdate(
    filter,
    { status: 'resolved', resolvedAt: now, resolvedBy: actor === 'auto' ? 'auto' : 'customer' },
    { returnDocument: 'after' },
  ).lean();
  if (!booking) {
    if (actor === 'auto') return null;
    throw await transitionError(bookingId, actor.id, 'resolve');
  }

  await SupportRequest.updateOne({ _id: booking.requestId }, { status: 'resolved', resolvedAt: now });
  await createEarning(booking);
  await MechanicProfile.updateOne({ userId: booking.mechanicId }, { $inc: { 'stats.requestsHelped': 1 } });

  const request = await SupportRequest.findById(booking.requestId).select('title').lean();
  if (booking.conversationId)
    await postSystemMessage(
      booking.conversationId,
      'booking_resolved',
      actor === 'auto' ? 'This request was closed automatically.' : 'The customer marked this request as resolved.',
    );
  await notify(booking.mechanicId, 'request_resolved', {
    title: 'Request resolved',
    body: `"${request?.title ?? booking.service.name}" was marked resolved. Your earnings are on the way.`,
    data: { bookingId: booking._id, requestId: booking.requestId },
  });
  if (actor === 'auto')
    await notify(booking.customerId, 'request_resolved', {
      title: 'Request closed',
      body: `"${request?.title ?? booking.service.name}" was closed automatically. Need more help? Open a new request.`,
      data: { bookingId: booking._id, requestId: booking.requestId },
    });
  return actor === 'auto' ? booking : serializeOne(booking, actor.id);
}

async function transitionError(bookingId: string, userId: string, action: string) {
  const b = await Booking.findById(bookingId).select('status customerId mechanicId respondBy').lean();
  if (!b || (String(b.customerId) !== userId && String(b.mechanicId) !== userId)) return ApiError.notFound('Booking not found');
  if (action === 'accept' && b.status === 'awaiting_mechanic' && b.respondBy && b.respondBy <= new Date())
    return ApiError.conflict('The time to accept this request has passed', 'BOOKING_EXPIRED');
  return ApiError.conflict(`Cannot ${action} a booking that is ${b.status.replace('_', ' ')}`, 'INVALID_BOOKING_STATE');
}

// ─── Scheduled jobs ────────────────────────────────────────────

/** Mechanic didn't accept in time → expired + full refund. */
export async function expireOverdueBookings(): Promise<number> {
  const overdue = await Booking.find({ status: 'awaiting_mechanic', respondBy: { $lte: new Date() } }).limit(200).lean();
  let count = 0;
  for (const b of overdue) {
    const booking = await Booking.findOneAndUpdate(
      { _id: b._id, status: 'awaiting_mechanic' },
      { status: 'expired', expiredAt: new Date() },
      { returnDocument: 'after' },
    ).lean();
    if (!booking) continue;
    count++;
    try {
      await refundInFull(booking, 'mechanic_no_response');
    } catch {
      continue; // logged; retried by ops
    }
    await reopenRequest(booking);
    const mechanic = (await publicUserSummaries([booking.mechanicId])).get(String(booking.mechanicId));
    if (booking.conversationId)
      await postSystemMessage(booking.conversationId, 'booking_expired', 'The mechanic did not respond in time. You have been refunded in full.');
    await notify(booking.customerId, 'booking_expired', {
      title: 'No response: full refund issued',
      body: `${mechanic?.fullName ?? 'The mechanic'} didn't respond in time. You were refunded ${formatUsd(booking.pricing.totalCents)}.`,
      data: { bookingId: booking._id, requestId: booking.requestId },
    });
    await notify(booking.mechanicId, 'booking_expired', {
      title: 'Request expired',
      body: `You didn't accept "${booking.service.name}" in time, so the customer was refunded.`,
      data: { bookingId: booking._id },
    });
  }
  return count;
}

/** Accepted bookings the customer never closes are resolved after AUTO_RESOLVE_DAYS (unless a refund case is open). */
export async function autoResolveStaleBookings(): Promise<number> {
  const stale = await Booking.find({
    status: 'active',
    autoResolveAt: { $lte: new Date() },
    refundStatus: { $ne: 'pending' },
  })
    .limit(200)
    .lean();
  let count = 0;
  for (const b of stale) if (await resolveBooking('auto', String(b._id))) count++;
  return count;
}

// ─── Queries ───────────────────────────────────────────────────

export async function getBookingForParticipant(userId: string, bookingId: string) {
  const booking = await Booking.findById(bookingId).lean();
  if (!booking || (String(booking.customerId) !== userId && String(booking.mechanicId) !== userId))
    throw ApiError.notFound('Booking not found');
  return serializeOne(booking, userId);
}

export async function listCustomerBookings(customerId: string, status: BookingStatus | undefined, page: number, limit: number) {
  const filter: Record<string, unknown> = { customerId, status: status ?? { $ne: 'pending_payment' } };
  const [items, total] = await Promise.all([
    Booking.find(filter).sort({ createdAt: -1 }).skip(skipFor(page, limit)).limit(limit).lean(),
    Booking.countDocuments(filter),
  ]);
  return toPage(await serializeBookings(items, customerId), total, page, limit);
}

const MECHANIC_TABS: Record<string, BookingStatus[]> = {
  all: ['awaiting_mechanic', 'active', 'resolved'],
  pending: ['awaiting_mechanic'],
  active: ['active'],
  resolved: ['resolved'],
  closed: ['declined', 'expired', 'cancelled'],
};

export async function listMechanicBookings(mechanicId: string, tab: keyof typeof MECHANIC_TABS, page: number, limit: number) {
  const filter = { mechanicId, status: { $in: MECHANIC_TABS[tab] } };
  const [items, total, counts] = await Promise.all([
    Booking.find(filter).sort({ status: 1, createdAt: -1 }).skip(skipFor(page, limit)).limit(limit).lean(),
    Booking.countDocuments(filter),
    Booking.aggregate<{ _id: BookingStatus; n: number }>([
      { $match: { mechanicId: new Types.ObjectId(mechanicId), status: { $in: MECHANIC_TABS.all } } },
      { $group: { _id: '$status', n: { $sum: 1 } } },
    ]),
  ]);
  const byStatus = Object.fromEntries(counts.map((c) => [c._id, c.n]));
  return {
    counts: {
      all: (byStatus.awaiting_mechanic ?? 0) + (byStatus.active ?? 0) + (byStatus.resolved ?? 0),
      pending: byStatus.awaiting_mechanic ?? 0,
      active: byStatus.active ?? 0,
      resolved: byStatus.resolved ?? 0,
    },
    ...toPage(await serializeBookings(items, mechanicId), total, page, limit),
  };
}

/** Mechanic home: activity stats + requests waiting for accept/decline. */
export async function mechanicDashboard(mechanicId: string) {
  const [profile, pending] = await Promise.all([
    MechanicProfile.findOne({ userId: mechanicId }).lean(),
    Booking.find({ mechanicId, status: 'awaiting_mechanic' }).sort({ respondBy: 1 }).limit(5).lean(),
  ]);
  if (!profile) throw ApiError.notFound('Mechanic profile not found');
  return {
    verificationStatus: profile.verificationStatus,
    isListed: profile.isListed,
    payoutStatus: profile.payoutStatus,
    activity: {
      requestsHelped: profile.stats.requestsHelped,
      helpfulRating: profile.stats.avgRating,
      helpfulCount: profile.stats.helpfulCount,
      ratingCount: profile.stats.ratingCount,
    },
    pendingRequests: await serializeBookings(pending, mechanicId),
  };
}

export async function bookingIdsForRequest(requestId: Id) {
  return Booking.find({ requestId }).select('_id status mechanicId').lean();
}
