import { Types } from 'mongoose';
import { z } from 'zod';
import { ApiError } from '../../utils/errors';
import { idParams } from '../../utils/validation';
import { Booking } from '../bookings/booking.model';
import { Message } from '../chat/chat.model';
import { MechanicProfile } from '../mechanics/mechanic.model';
import { Payment } from '../payments/payment.model';
import { RefundCase, type IRefundCase } from '../refunds/refund.model';
import { decideRefundCase, serializeCase } from '../refunds/refunds.service';
import { Report, type IReport } from '../reports/report.model';
import { SupportRequest } from '../requests/request.model';
import { Review } from '../reviews/review.model';
import { recomputeMechanicReviewStats } from '../reviews/reviews.service';
import { User } from '../users/user.model';
import { createAdminRouter } from './core/admin-router';
import { auditFor, notesFor, recordAudit } from './core/audit';
import { filterValue, iso, listQuery, listResponse, mongoSort, searchRegex, skip } from './core/list';
import { accountStatus, avatarOf, catalogNames, displayName, loadUsers, toRatings, toSupportRequests } from './core/mappers';
import { toReports } from './core/report-mapper';
import { restrictAccount } from './users.routes';
import type { Request } from 'express';

const reasonBody = z.object({ reason: z.string().trim().min(1, 'Choose a reason.').max(300), note: z.string().trim().max(1000).optional() });
const SUSPENSION_DAYS = 7;

// ─── Reports ────────────────────────────────────────────────────

const reports = createAdminRouter('/reports');

reports.get('', {
  permission: 'reports.view',
  query: listQuery,
  handler: async ({ query }) => {
    const filter: Record<string, unknown> = {};
    const status = filterValue(query, 'status');
    if (status) filter.status = status;
    const targetType = filterValue(query, 'targetType');
    if (targetType) filter.targetType = targetType;
    const rx = searchRegex(query.q);
    if (rx) {
      const users = await User.find({ fullName: rx }, { _id: 1 }).limit(200).lean();
      filter.$or = [{ targetLabel: rx }, { details: rx }, { reporterId: { $in: users.map((u) => u._id) } }];
    }
    if (filterValue(query, 'repeat') === 'true') {
      const repeated = await Report.aggregate<{ _id: Types.ObjectId }>([
        { $group: { _id: '$targetId', n: { $sum: 1 } } },
        { $match: { n: { $gt: 1 } } },
      ]);
      filter.targetId = { $in: repeated.map((r) => r._id) };
    }
    const [rows, total, counts, repeatOpen] = await Promise.all([
      Report.find(filter).sort(mongoSort(query.sort, { createdAt: 'createdAt', status: 'status' })).skip(skip(query)).limit(query.pageSize).lean(),
      Report.countDocuments(filter),
      Report.aggregate<{ _id: string; n: number }>([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
      Report.aggregate<{ n: number }>([
        { $match: { status: 'open' } },
        { $group: { _id: '$targetId', n: { $sum: 1 } } },
        { $match: { n: { $gt: 1 } } },
        { $count: 'n' },
      ]),
    ]);
    const by = new Map(counts.map((c) => [c._id, c.n]));
    return listResponse(await toReports(rows), total, query, {
      summary: {
        totalReports: [...by.values()].reduce((a, b) => a + b, 0),
        openReports: by.get('open') ?? 0,
        repeatOpenReports: repeatOpen[0]?.n ?? 0,
        actionedReports: by.get('actioned') ?? 0,
        dismissedReports: by.get('dismissed') ?? 0,
      },
    });
  },
});

/** What the report points at, for the detail page and the available actions. */
async function reportTarget(r: IReport) {
  const ownerDoc = r.targetOwnerId ? await User.findById(r.targetOwnerId).lean() : null;
  const owner = ownerDoc
    ? {
        id: String(ownerDoc._id),
        name: ownerDoc.fullName,
        role: ownerDoc.role === 'mechanic' ? ('mechanic' as const) : ('user' as const),
        status: accountStatus(ownerDoc),
        suspendedUntil: ownerDoc.status === 'suspended' ? iso(ownerDoc.suspendedUntil) : null,
      }
    : null;
  const id = String(r.targetId);
  const base = { type: r.targetType, id, owner };
  switch (r.targetType) {
    case 'user':
    case 'mechanic':
      return { ...base, linkId: id, title: ownerDoc?.fullName ?? r.targetLabel, description: ownerDoc?.email ?? null, score: null, state: owner?.status ?? null, removed: false, exists: Boolean(ownerDoc) };
    case 'request': {
      const req = await SupportRequest.findById(id).lean();
      return { ...base, linkId: id, title: req?.title ?? r.targetLabel, description: req?.description ?? null, score: null, state: req?.status ?? null, removed: Boolean(req?.removedAt), exists: Boolean(req) };
    }
    case 'message': {
      const m = await Message.findById(id).lean();
      return {
        ...base,
        linkId: m ? String(m.conversationId) : id,
        title: `Message from ${owner?.name ?? 'user'}`,
        description: m?.removedAt ? null : (m?.text ?? null),
        score: null,
        state: m?.removedAt ? 'removed' : 'visible',
        removed: Boolean(m?.removedAt),
        exists: Boolean(m),
      };
    }
    case 'rating': {
      const rv = await Review.findById(id).lean();
      return {
        ...base,
        linkId: id,
        title: `Review${rv?.rating ? ` (${rv.rating}★)` : ''}`,
        description: rv?.comment ?? null,
        score: rv?.rating ?? null,
        state: rv ? (rv.visible === false ? 'hidden' : 'visible') : null,
        removed: rv?.visible === false,
        exists: Boolean(rv),
      };
    }
  }
}

async function loadReport(id: string) {
  const r = await Report.findById(id);
  if (!r) throw ApiError.notFound('Report not found.', 'REPORT_NOT_FOUND');
  return r;
}

async function reportDetail(id: string) {
  const r = (await Report.findById(id).lean())!;
  const related = await Report.find({ targetType: r.targetType, targetId: r.targetId, _id: { $ne: r._id } }).sort({ createdAt: -1 }).limit(20).lean();
  return {
    report: (await toReports([r]))[0],
    target: await reportTarget(r),
    relatedReports: await toReports(related),
    assigneeName: null,
    notes: await notesFor('report', id),
    audit: await auditFor('report', id),
  };
}

reports.get('/:id', { permission: 'reports.view', params: idParams, handler: async ({ params }) => (await loadReport(params.id), reportDetail(params.id)) });

async function closeReport(req: Request, r: InstanceType<typeof Report>, outcome: 'dismissed' | 'warning' | 'remove_content' | 'suspend_user', body: { reason: string; note?: string }) {
  const before = { status: r.status };
  r.status = outcome === 'dismissed' ? 'dismissed' : 'actioned';
  r.resolution = { outcome, reason: body.reason, note: body.note ?? null, adminName: req.admin!.name, resolvedAt: new Date() };
  await r.save();
  // Close duplicate open reports about the same thing with the same decision.
  await Report.updateMany(
    { targetType: r.targetType, targetId: r.targetId, status: 'open', _id: { $ne: r._id } },
    { status: r.status, resolution: r.resolution },
  );
  await recordAudit(req, {
    action: outcome === 'dismissed' ? 'report.dismissed' : `report.${outcome}`,
    targetType: 'report',
    targetId: String(r._id),
    targetLabel: r.targetLabel,
    reason: body.reason,
    note: body.note,
    before,
    after: { status: r.status, outcome },
  });
}

reports.post('/:id/dismiss', {
  permission: 'reports.action',
  params: idParams,
  body: reasonBody,
  handler: async ({ req, params, body }) => {
    const r = await loadReport(params.id);
    if (r.status !== 'open') throw ApiError.conflict('A decision has already been made on this report.', 'REPORT_CLOSED');
    await closeReport(req, r, 'dismissed', body);
    return (await toReports([r.toObject()]))[0];
  },
});

reports.post('/:id/action', {
  permission: 'reports.action',
  params: idParams,
  body: reasonBody.extend({ actionType: z.enum(['warning', 'remove_content', 'suspend_user']) }),
  handler: async ({ req, params, body }) => {
    const r = await loadReport(params.id);
    if (r.status !== 'open') throw ApiError.conflict('A decision has already been made on this report.', 'REPORT_CLOSED');
    const note = 'Action taken from a safety report.';
    if (body.actionType === 'suspend_user') {
      const owner = r.targetOwnerId ? await User.findById(r.targetOwnerId) : null;
      if (!owner || owner.status === 'deleted') throw ApiError.conflict('The account behind this report no longer exists.', 'ACTION_NOT_AVAILABLE');
      await restrictAccount(req, owner, 'suspend', { reason: body.reason, note, durationDays: SUSPENSION_DAYS });
    }
    if (body.actionType === 'remove_content') {
      if (r.targetType === 'request') {
        await SupportRequest.updateOne({ _id: r.targetId, removedAt: null }, { removedAt: new Date() });
        await recordAudit(req, { action: 'request.removed', targetType: 'request', targetId: String(r.targetId), targetLabel: r.targetLabel, reason: body.reason, note });
      } else if (r.targetType === 'message') {
        const m = await Message.findOneAndUpdate(
          { _id: r.targetId, removedAt: null },
          { removedAt: new Date(), removedByAdminName: req.admin!.name, removalReason: body.reason },
        );
        if (m) await recordAudit(req, { action: 'conversation.message_removed', targetType: 'conversation', targetId: String(m.conversationId), targetLabel: r.targetLabel, reason: body.reason, note });
      } else if (r.targetType === 'rating') {
        const rv = await Review.findOneAndUpdate({ _id: r.targetId, visible: { $ne: false } }, { visible: false, hiddenReason: body.reason });
        if (rv) {
          await recomputeMechanicReviewStats(rv.mechanicId);
          await recordAudit(req, { action: 'rating.hidden', targetType: 'rating', targetId: String(rv._id), targetLabel: r.targetLabel, reason: body.reason, note });
        }
      } else {
        throw ApiError.conflict('Accounts can’t be removed from a report. Suspend or block them instead.', 'ACTION_NOT_AVAILABLE');
      }
    }
    await closeReport(req, r, body.actionType, body);
    return (await toReports([r.toObject()]))[0];
  },
});

// ─── Disputes = refund cases ────────────────────────────────────

const disputes = createAdminRouter('/disputes');

function disputeStatus(c: IRefundCase) {
  switch (c.status) {
    case 'approved':
      return 'resolved_refund';
    case 'rejected':
      return 'resolved_no_refund';
    case 'cancelled':
      return 'withdrawn';
    default:
      // Waiting on the mechanic first, then on Pocket Wrench.
      return c.mechanicResponse?.respondedAt || c.mechanicRespondBy <= new Date() ? 'under_review' : 'open';
  }
}

async function toDisputes(cases: IRefundCase[]) {
  const [users, bookings] = await Promise.all([
    loadUsers(cases.flatMap((c) => [c.customerId, c.mechanicId])),
    Booking.find({ _id: { $in: cases.map((c) => c.bookingId) } }, { requestId: 1, service: 1 }).lean(),
  ]);
  const bookingBy = new Map(bookings.map((b) => [String(b._id), b]));
  return cases.map((c) => {
    const b = bookingBy.get(String(c.bookingId));
    return {
      id: String(c._id),
      caseNo: c.caseNo,
      requestId: b ? String(b.requestId) : '',
      bookingId: String(c.bookingId),
      paymentId: String(c.paymentId),
      userId: String(c.customerId),
      userName: displayName(users.get(String(c.customerId))),
      mechanicId: String(c.mechanicId),
      mechanicName: displayName(users.get(String(c.mechanicId))),
      amountCents: c.requestedCents,
      approvedCents: c.approvedCents ?? null,
      amountType: c.amountType,
      currency: 'USD' as const,
      claimReason: c.details,
      reason: c.reason,
      status: disputeStatus(c),
      mechanicResponded: Boolean(c.mechanicResponse?.respondedAt),
      mechanicRespondBy: iso(c.mechanicRespondBy),
      serviceName: b?.service.name ?? null,
      createdAt: iso(c.createdAt)!,
    };
  });
}

disputes.get('', {
  permission: 'payments.view',
  query: listQuery,
  handler: async ({ query }) => {
    const now = new Date();
    const status = filterValue(query, 'status') ?? { open: 'open', under_review: 'under_review', refunded: 'resolved_refund' }[filterValue(query, 'preset') ?? ''];
    const filter: Record<string, unknown> = {};
    if (status === 'resolved_refund') filter.status = 'approved';
    if (status === 'resolved_no_refund') filter.status = 'rejected';
    if (status === 'withdrawn') filter.status = 'cancelled';
    if (status === 'open') Object.assign(filter, { status: 'under_review', 'mechanicResponse.respondedAt': null, mechanicRespondBy: { $gt: now } });
    if (status === 'under_review')
      Object.assign(filter, { status: 'under_review', $or: [{ 'mechanicResponse.respondedAt': { $ne: null } }, { mechanicRespondBy: { $lte: now } }] });
    const rx = searchRegex(query.q);
    if (rx) {
      const users = await User.find({ fullName: rx }, { _id: 1 }).limit(200).lean();
      const ids = users.map((u) => u._id);
      const or = [{ caseNo: rx }, { details: rx }, { customerId: { $in: ids } }, { mechanicId: { $in: ids } }];
      if (filter.$or) filter.$and = [{ $or: filter.$or }, { $or: or }];
      else filter.$or = or;
      if (filter.$and) delete filter.$or;
    }
    const [rows, total, agg] = await Promise.all([
      RefundCase.find(filter).sort(mongoSort(query.sort, { createdAt: 'createdAt', amountCents: 'requestedCents' })).skip(skip(query)).limit(query.pageSize).lean(),
      RefundCase.countDocuments(filter),
      RefundCase.aggregate<{ _id: string; n: number; cents: number }>([
        { $group: { _id: '$status', n: { $sum: 1 }, cents: { $sum: '$requestedCents' } } },
      ]),
    ]);
    const all = await RefundCase.find({ status: 'under_review' }, { mechanicResponse: 1, mechanicRespondBy: 1, status: 1 }).lean();
    const by = new Map(agg.map((a) => [a._id, a]));
    return listResponse(await toDisputes(rows), total, query, {
      summary: {
        openClaims: all.filter((c) => disputeStatus(c as IRefundCase) === 'open').length,
        underReview: all.filter((c) => disputeStatus(c as IRefundCase) === 'under_review').length,
        amountInDisputeCents: by.get('under_review')?.cents ?? 0,
        refundedClaims: by.get('approved')?.n ?? 0,
      },
    });
  },
});

disputes.get('/:id', {
  permission: 'payments.view',
  params: idParams,
  handler: async ({ params }) => {
    const c = await RefundCase.findById(params.id).lean();
    if (!c) throw ApiError.notFound('Dispute claim not found.', 'DISPUTE_NOT_FOUND');
    const payment = await Payment.findById(c.paymentId, { amountCents: 1, refundedCents: 1, receiptNo: 1 }).lean();
    return {
      dispute: (await toDisputes([c]))[0],
      case: await serializeCase(c, String(c.customerId)),
      timeline: c.timeline.map((t) => ({ event: t.event, at: iso(t.at), note: t.note ?? null })),
      payment: payment ? { amountCents: payment.amountCents, refundedCents: payment.refundedCents, receiptNo: payment.receiptNo ?? null } : null,
      notes: await notesFor('dispute', params.id),
      audit: await auditFor('dispute', params.id),
    };
  },
});

disputes.post('/:id/resolve', {
  permission: 'payments.refund',
  params: idParams,
  body: reasonBody.extend({
    resolution: z.enum(['refund_full', 'partial_refund', 'deny']),
    amountCents: z.number().int().min(1).optional(),
  }),
  handler: async ({ req, admin, params, body }) => {
    const c = await RefundCase.findById(params.id).lean();
    if (!c) throw ApiError.notFound('Dispute claim not found.', 'DISPUTE_NOT_FOUND');
    if (c.status !== 'under_review') throw ApiError.conflict('This claim already has a decision.', 'DISPUTE_CLOSED');
    if (body.resolution === 'partial_refund' && !body.amountCents)
      throw ApiError.badRequest('Enter the amount to refund.', 'AMOUNT_REQUIRED');
    if (body.resolution === 'partial_refund' && body.amountCents! > c.requestedCents)
      throw ApiError.badRequest('The refund can’t be more than the amount claimed.', 'AMOUNT_TOO_HIGH');
    const note = [body.reason, body.note].filter(Boolean).join(' — ');
    await decideRefundCase(params.id, {
      approve: body.resolution !== 'deny',
      approvedCents: body.resolution === 'partial_refund' ? body.amountCents : c.requestedCents,
      note,
      decidedBy: admin.id,
    });
    const after = (await RefundCase.findById(params.id).lean())!;
    await recordAudit(req, {
      action: `dispute.${disputeStatus(after)}`,
      targetType: 'dispute',
      targetId: params.id,
      targetLabel: `Refund case ${c.caseNo}`,
      reason: body.reason,
      note: body.note,
      before: { status: 'under_review', requestedCents: c.requestedCents },
      after: { status: after.status, approvedCents: after.approvedCents ?? 0 },
    });
    return (await toDisputes([after]))[0];
  },
});

// ─── Ratings & reviews ──────────────────────────────────────────

const ratings = createAdminRouter('/ratings');

const SUSPICIOUS = { suspiciousReason: { $ne: null } };

ratings.get('', {
  permission: 'ratings.view',
  query: listQuery,
  handler: async ({ query }) => {
    const filter: Record<string, unknown> = { removedAt: null };
    const score = filterValue(query, 'score');
    if (score === 'low') filter.rating = { $lte: 2 };
    else if (score) filter.rating = Number(score);
    const visibility = filterValue(query, 'visibility');
    if (visibility === 'visible') filter.visible = { $ne: false };
    if (visibility === 'hidden') filter.visible = false;
    const signal = filterValue(query, 'signal');
    if (signal === 'suspicious') Object.assign(filter, SUSPICIOUS);
    if (signal === 'reported') filter._id = { $in: await Report.distinct('targetId', { targetType: 'rating', status: 'open' }) };
    const rx = searchRegex(query.q);
    if (rx) {
      const users = await User.find({ fullName: rx }, { _id: 1 }).limit(200).lean();
      const ids = users.map((u) => u._id);
      filter.$or = [{ comment: rx }, { customerId: { $in: ids } }, { mechanicId: { $in: ids } }];
    }
    const [rows, total, agg] = await Promise.all([
      Review.find(filter).sort(mongoSort(query.sort, { createdAt: 'createdAt', score: 'rating' })).skip(skip(query)).limit(query.pageSize).lean(),
      Review.countDocuments(filter),
      Review.aggregate<{ total: number; visible: number; avg: number | null; suspiciousVisible: number; low: number; hidden: number }>([
        { $match: { removedAt: null } },
        {
          $group: {
            _id: null,
            total: { $sum: 1 },
            visible: { $sum: { $cond: [{ $ne: ['$visible', false] }, 1, 0] } },
            avg: { $avg: { $cond: [{ $and: [{ $ne: ['$visible', false] }, { $gt: ['$rating', 0] }] }, '$rating', null] } },
            suspiciousVisible: { $sum: { $cond: [{ $and: [{ $ne: ['$visible', false] }, { $ne: [{ $ifNull: ['$suspiciousReason', null] }, null] }] }, 1, 0] } },
            low: { $sum: { $cond: [{ $and: [{ $gt: ['$rating', 0] }, { $lte: ['$rating', 2] }] }, 1, 0] } },
            hidden: { $sum: { $cond: [{ $eq: ['$visible', false] }, 1, 0] } },
          },
        },
      ]),
    ]);
    const s = agg[0];
    return listResponse(await toRatings(rows), total, query, {
      summary: {
        totalReviews: s?.total ?? 0,
        averageScore: s?.avg != null ? Math.round(s.avg * 10) / 10 : null,
        visibleReviews: s?.visible ?? 0,
        suspiciousVisible: s?.suspiciousVisible ?? 0,
        lowRatings: s?.low ?? 0,
        hiddenReviews: s?.hidden ?? 0,
      },
    });
  },
});

async function ratingDetail(id: string) {
  const rv = await Review.findById(id).lean();
  if (!rv) throw ApiError.notFound('Review not found.', 'RATING_NOT_FOUND');
  const [profile, mech, booking, reportsAbout, others, sameReviewer, hiddenCount] = await Promise.all([
    MechanicProfile.findOne({ userId: rv.mechanicId }).lean(),
    User.findById(rv.mechanicId, { fullName: 1, avatarKey: 1 }).lean(),
    Booking.findById(rv.bookingId, { requestId: 1 }).lean(),
    Report.find({ targetType: 'rating', targetId: rv._id }).sort({ createdAt: -1 }).lean(),
    Review.find({ mechanicId: rv.mechanicId, _id: { $ne: rv._id } }).sort({ createdAt: -1 }).limit(10).lean(),
    Review.countDocuments({ mechanicId: rv.mechanicId, customerId: rv.customerId }),
    Review.countDocuments({ mechanicId: rv.mechanicId, visible: false }),
  ]);
  const request = booking ? await SupportRequest.findById(booking.requestId).lean() : null;
  const names = await catalogNames();
  return {
    rating: (await toRatings([rv]))[0],
    mechanic: profile
      ? {
          id: String(rv.mechanicId),
          name: mech?.fullName ?? profile.displayName,
          avatarUrl: avatarOf(mech),
          tradeName: profile.trade ? (names.trades.get(profile.trade) ?? profile.trade) : '',
          ratingAvg: profile.stats.avgRating,
          ratingCount: profile.stats.ratingCount,
          hiddenCount,
        }
      : null,
    request: request ? { id: String(request._id), title: request.title, status: (await toSupportRequests([request], names))[0]!.status } : null,
    reports: await toReports(reportsAbout),
    otherReviews: await toRatings(others),
    reviewerReviewsOfMechanic: sameReviewer,
    notes: await notesFor('rating', id),
    audit: await auditFor('rating', id),
  };
}

ratings.get('/:id', { permission: 'ratings.view', params: idParams, handler: ({ params }) => ratingDetail(params.id) });

ratings.post('/:id/visibility', {
  permission: 'ratings.moderate',
  params: idParams,
  body: reasonBody.extend({ visible: z.boolean() }),
  handler: async ({ req, params, body }) => {
    const rv = await Review.findById(params.id);
    if (!rv) throw ApiError.notFound('Review not found.', 'RATING_NOT_FOUND');
    if ((rv.visible !== false) === body.visible)
      throw ApiError.conflict(body.visible ? 'This review is already visible.' : 'This review is already hidden.', 'VISIBILITY_UNCHANGED');
    const avgBefore = (await MechanicProfile.findOne({ userId: rv.mechanicId }, { 'stats.avgRating': 1 }).lean())?.stats.avgRating ?? 0;
    rv.visible = body.visible;
    rv.hiddenReason = body.visible ? null : body.reason;
    await rv.save();
    await recomputeMechanicReviewStats(rv.mechanicId);
    const avgAfter = (await MechanicProfile.findOne({ userId: rv.mechanicId }, { 'stats.avgRating': 1 }).lean())?.stats.avgRating ?? 0;
    const mechName = (await User.findById(rv.mechanicId, { fullName: 1 }).lean())?.fullName ?? 'mechanic';
    await recordAudit(req, {
      action: body.visible ? 'rating.restored' : 'rating.hidden',
      targetType: 'rating',
      targetId: params.id,
      targetLabel: `Review of ${mechName}`,
      reason: body.reason,
      note: body.note,
      before: { visible: !body.visible, mechanicRatingAvg: avgBefore },
      after: { visible: body.visible, mechanicRatingAvg: avgAfter },
    });
    return (await toRatings([rv.toObject()]))[0];
  },
});

export { reports as reportsRouter, disputes as disputesRouter, ratings as ratingsRouter };
