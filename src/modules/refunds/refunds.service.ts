import { Types } from 'mongoose';
import type { AuthUser } from '../../core/types';
import { addDays, addHours } from '../../utils/dates';
import { ApiError } from '../../utils/errors';
import { formatUsd } from '../../utils/money';
import { toPage, skipFor } from '../../utils/pagination';
import { Booking } from '../bookings/booking.model';
import { consumeMedia, serializeMediaRefSigned, toMediaRef } from '../media/media.service';
import { notify } from '../notifications/notifications.service';
import { Payment } from '../payments/payment.model';
import { issueRefund } from '../payments/payments.service';
import { applyRefundToEarning, holdEarning, releaseHold } from '../payouts/ledger.service';
import { SupportRequest } from '../requests/request.model';
import { nextCaseNo } from '../system/counter.model';
import { getSettings } from '../system/settings.service';
import { publicUserSummaries } from '../users/users.service';
import { RefundCase, type IRefundCase, type RefundReason } from './refund.model';

const REASON_LABELS: Record<RefundReason, string> = {
  expert_no_response: "Expert didn't respond",
  problem_not_resolved: "Problem wasn't resolved",
  charged_incorrectly: 'Charged incorrectly',
  other: 'Something else',
};

export async function serializeCase(c: IRefundCase, viewerId: string) {
  const [people, booking] = await Promise.all([
    publicUserSummaries([c.customerId, c.mechanicId]),
    Booking.findById(c.bookingId).select('service requestId').lean(),
  ]);
  const payment = await Payment.findById(c.paymentId).select('receiptNo paidAt amountCents').lean();
  const request = booking ? await SupportRequest.findById(booking.requestId).select('title').lean() : null;
  const mechanic = people.get(String(c.mechanicId));
  const now = new Date();
  const respondedAt = c.mechanicResponse?.respondedAt;
  const decided = ['approved', 'rejected'].includes(c.status);

  return {
    id: String(c._id),
    caseNo: c.caseNo,
    status: c.status,
    viewerRole: String(c.customerId) === viewerId ? 'customer' : 'mechanic',
    payment: {
      id: String(c.paymentId),
      receiptNo: payment?.receiptNo ?? null,
      paidAt: payment?.paidAt ?? null,
      amountCents: payment?.amountCents ?? null,
    },
    title: `${booking?.service.name ?? 'Service'} · ${mechanic?.fullName ?? ''}`,
    request: request ? { id: String(request._id), title: request.title } : null,
    customer: people.get(String(c.customerId)) ?? null,
    mechanic: mechanic ?? null,
    reason: c.reason,
    reasonLabel: REASON_LABELS[c.reason],
    details: c.details,
    amountType: c.amountType,
    requestedCents: c.requestedCents,
    approvedCents: c.approvedCents ?? null,
    evidence: await Promise.all(c.evidence.map((e) => serializeMediaRefSigned({ ...e, isPrivate: true }))),
    additionalInfo: c.additionalInfo,
    mechanicResponse: c.mechanicResponse?.respondedAt ? c.mechanicResponse : null,
    mechanicRespondBy: c.mechanicRespondBy,
    decisionNote: c.decisionNote ?? null,
    /** For the "Refund Request" progress tracker. */
    steps: [
      { key: 'submitted', label: 'Request submitted', done: true, at: c.createdAt },
      {
        key: 'expert_notified',
        label: 'Expert notified',
        done: true,
        at: c.createdAt,
        note: respondedAt
          ? `${mechanic?.fullName ?? 'The expert'} replied`
          : `${mechanic?.fullName ?? 'The expert'} has until ${c.mechanicRespondBy.toISOString()} to respond`,
        respondedAt: respondedAt ?? null,
      },
      {
        key: 'under_review',
        label: 'Under review',
        done: decided,
        current: c.status === 'under_review' && (Boolean(respondedAt) || c.mechanicRespondBy <= now),
        note: 'Pocket Wrench is reviewing the conversation and evidence. Usually within 3 business days.',
      },
      {
        key: 'decision',
        label: 'Decision',
        done: decided || c.status === 'cancelled',
        outcome: c.status === 'under_review' ? null : c.status,
        at: c.decidedAt ?? null,
      },
    ],
    paymentOnHold: c.status === 'under_review',
    createdAt: c.createdAt,
  };
}

export async function createRefundCase(
  customerId: string,
  input: {
    bookingId: string;
    reason: RefundReason;
    amountType: 'full' | 'partial';
    amountCents?: number;
    details: string;
    evidenceMediaIds?: string[];
  },
) {
  const booking = await Booking.findOne({ _id: input.bookingId, customerId }).lean();
  if (!booking || !booking.paymentId) throw ApiError.notFound('Booking not found');
  if (!['active', 'resolved'].includes(booking.status))
    throw ApiError.conflict(
      booking.status === 'awaiting_mechanic'
        ? 'The mechanic has not accepted yet. Cancel the booking for an instant full refund.'
        : 'This booking cannot be refunded',
      'BOOKING_NOT_REFUNDABLE',
    );
  const payment = await Payment.findById(booking.paymentId).lean();
  if (!payment || !['paid', 'partially_refunded'].includes(payment.status))
    throw ApiError.conflict('This payment cannot be refunded', 'PAYMENT_NOT_REFUNDABLE');

  const settings = await getSettings();
  if (payment.paidAt && addDays(payment.paidAt, settings.refundWindowDays) < new Date())
    throw ApiError.conflict(`Refunds can be requested within ${settings.refundWindowDays} days of payment`, 'REFUND_WINDOW_CLOSED');
  if (await RefundCase.exists({ bookingId: booking._id, status: 'under_review' }))
    throw ApiError.conflict('A refund request for this payment is already under review', 'REFUND_ALREADY_OPEN');

  const remaining = payment.amountCents - payment.refundedCents;
  const requested = input.amountType === 'full' ? remaining : (input.amountCents ?? 0);
  if (requested < 100 || requested > remaining)
    throw ApiError.unprocessable(`Refund amount must be between $1.00 and ${formatUsd(remaining)}`, 'INVALID_REFUND_AMOUNT');

  const caseId = new Types.ObjectId();
  const media = await consumeMedia(customerId, input.evidenceMediaIds ?? [], 'refund_evidence', {
    attachTo: { type: 'refund_case', id: caseId },
  });
  const now = new Date();
  const refundCase = await RefundCase.create({
    _id: caseId,
    caseNo: await nextCaseNo(),
    bookingId: booking._id,
    paymentId: payment._id,
    customerId,
    mechanicId: booking.mechanicId,
    reason: input.reason,
    details: input.details,
    amountType: input.amountType,
    requestedCents: requested,
    evidence: media.map((m) => ({ ...toMediaRef(m), addedBy: new Types.ObjectId(customerId), addedAt: now })),
    mechanicRespondBy: addHours(now, settings.mechanicRefundResponseHours),
    timeline: [
      { event: 'submitted', at: now },
      { event: 'expert_notified', at: now },
    ],
  });

  await holdEarning(booking._id);
  await Booking.updateOne({ _id: booking._id }, { refundStatus: 'pending' });
  await notify(booking.mechanicId, 'refund_update', {
    title: 'Refund requested',
    body: `A customer requested a ${formatUsd(requested)} refund (${REASON_LABELS[input.reason]}). Respond within ${settings.mechanicRefundResponseHours} hours.`,
    data: { refundCaseId: refundCase._id, bookingId: booking._id },
  });
  return serializeCase(refundCase.toObject(), customerId);
}

async function caseForParticipant(user: AuthUser, caseId: string) {
  const c = await RefundCase.findById(caseId);
  if (!c || (String(c.customerId) !== user.id && String(c.mechanicId) !== user.id))
    throw ApiError.notFound('Refund request not found');
  return c;
}

export async function getRefundCase(user: AuthUser, caseId: string) {
  return serializeCase((await caseForParticipant(user, caseId)).toObject(), user.id);
}

export async function listRefundCases(user: AuthUser, page: number, limit: number) {
  const filter = user.role === 'mechanic' ? { mechanicId: user.id } : { customerId: user.id };
  const [items, total] = await Promise.all([
    RefundCase.find(filter).sort({ createdAt: -1 }).skip(skipFor(page, limit)).limit(limit).lean(),
    RefundCase.countDocuments(filter),
  ]);
  return toPage(await Promise.all(items.map((c) => serializeCase(c, user.id))), total, page, limit);
}

export async function addInformation(
  customerId: string,
  caseId: string,
  input: { message?: string; evidenceMediaIds?: string[] },
) {
  const c = await RefundCase.findOne({ _id: caseId, customerId });
  if (!c) throw ApiError.notFound('Refund request not found');
  if (c.status !== 'under_review') throw ApiError.conflict('This refund request is closed', 'REFUND_CLOSED');
  const now = new Date();
  if (input.message?.trim()) c.additionalInfo.push({ message: input.message.trim(), addedAt: now });
  const media = await consumeMedia(customerId, input.evidenceMediaIds ?? [], 'refund_evidence', {
    attachTo: { type: 'refund_case', id: c._id },
  });
  c.evidence.push(...media.map((m) => ({ ...toMediaRef(m), addedBy: new Types.ObjectId(customerId), addedAt: now })));
  c.timeline.push({ event: 'customer_added_info', at: now });
  await c.save();
  return serializeCase(c.toObject(), customerId);
}

export async function cancelRefundCase(customerId: string, caseId: string) {
  const c = await RefundCase.findOneAndUpdate(
    { _id: caseId, customerId, status: 'under_review' },
    { status: 'cancelled', $push: { timeline: { event: 'cancelled', at: new Date() } } },
    { returnDocument: 'after' },
  );
  if (!c) throw ApiError.conflict('This refund request cannot be cancelled', 'REFUND_CLOSED');
  const booking = await Booking.findById(c.bookingId).lean();
  await Booking.updateOne(
    { _id: c.bookingId },
    { refundStatus: booking && booking.refundedCents > 0 ? 'partial' : 'none' },
  );
  await releaseHold(c.bookingId);
  await notify(c.mechanicId, 'refund_update', {
    title: 'Refund request withdrawn',
    body: 'The customer withdrew their refund request. Your earnings are no longer on hold.',
    data: { refundCaseId: c._id },
  });
  return serializeCase(c.toObject(), customerId);
}

export async function mechanicRespond(mechanicId: string, caseId: string, input: { message: string; evidenceMediaIds?: string[] }) {
  const c = await RefundCase.findOne({ _id: caseId, mechanicId });
  if (!c) throw ApiError.notFound('Refund request not found');
  if (c.status !== 'under_review') throw ApiError.conflict('This refund request is closed', 'REFUND_CLOSED');
  if (c.mechanicResponse?.respondedAt) throw ApiError.conflict('You have already responded', 'ALREADY_RESPONDED');
  const now = new Date();
  c.mechanicResponse = { message: input.message, respondedAt: now };
  const media = await consumeMedia(mechanicId, input.evidenceMediaIds ?? [], 'refund_evidence', {
    attachTo: { type: 'refund_case', id: c._id },
  });
  c.evidence.push(...media.map((m) => ({ ...toMediaRef(m), addedBy: new Types.ObjectId(mechanicId), addedAt: now })));
  c.timeline.push({ event: 'expert_responded', at: now }, { event: 'under_review', at: now });
  await c.save();
  return serializeCase(c.toObject(), mechanicId);
}

/**
 * Approve or reject a refund request. Called by the admin panel (admin API pending the admin UI)
 * and by the dev tools in non-production environments.
 */
export async function decideRefundCase(
  caseId: string,
  decision: { approve: boolean; approvedCents?: number; note?: string; decidedBy?: string },
) {
  const c = await RefundCase.findOneAndUpdate(
    { _id: caseId, status: 'under_review' },
    {
      status: decision.approve ? 'approved' : 'rejected',
      decidedAt: new Date(),
      decidedBy: decision.decidedBy,
      decisionNote: decision.note,
    },
    { returnDocument: 'after' },
  );
  if (!c) throw ApiError.conflict('This refund request is not under review', 'REFUND_CLOSED');
  const booking = (await Booking.findById(c.bookingId).lean())!;

  if (!decision.approve) {
    c.timeline.push({ event: 'rejected', at: new Date(), note: decision.note });
    await c.save();
    await Booking.updateOne({ _id: booking._id }, { refundStatus: booking.refundedCents > 0 ? 'partial' : 'none' });
    await releaseHold(booking._id);
    await notify(c.customerId, 'refund_update', {
      title: 'Refund request declined',
      body: decision.note ?? `We reviewed case ${c.caseNo} and could not approve a refund.`,
      data: { refundCaseId: c._id },
    });
    await notify(c.mechanicId, 'refund_update', {
      title: 'Refund request closed',
      body: `Case ${c.caseNo} was closed in your favour. Your earnings are released.`,
      data: { refundCaseId: c._id },
    });
    return serializeCase(c.toObject(), String(c.customerId));
  }

  const amount = Math.min(decision.approvedCents ?? c.requestedCents, c.requestedCents);
  const { refundedCents, providerRefundId } = await issueRefund({
    paymentId: c.paymentId,
    amountCents: amount,
    reason: `refund_case_${c.caseNo}`,
    caseId: c._id,
  });
  c.approvedCents = refundedCents;
  c.providerRefundId = providerRefundId;
  c.timeline.push({ event: 'approved', at: new Date(), note: decision.note }, { event: 'refund_issued', at: new Date() });
  await c.save();

  const updatedBooking = (await Booking.findById(booking._id).lean())!;
  await applyRefundToEarning(updatedBooking, refundedCents);

  // A fully refunded booking that was still in progress is closed and the request reopened.
  if (updatedBooking.status === 'active' && updatedBooking.refundStatus === 'full') {
    await Booking.updateOne({ _id: booking._id }, { status: 'cancelled', cancelledAt: new Date() });
    await SupportRequest.updateOne(
      { _id: booking.requestId, activeBookingId: booking._id },
      { status: 'open', activeBookingId: null },
    );
  }

  await notify(c.customerId, 'refund_update', {
    title: 'Refund issued',
    body: `${formatUsd(refundedCents)} is on its way back to you. It can take 5–10 business days to show on your statement.`,
    data: { refundCaseId: c._id, paymentId: c.paymentId },
  });
  return serializeCase(c.toObject(), String(c.customerId));
}
