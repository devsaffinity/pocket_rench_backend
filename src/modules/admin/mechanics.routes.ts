import { Types, type PipelineStage } from 'mongoose';
import { z } from 'zod';
import { ApiError } from '../../utils/errors';
import { idParams } from '../../utils/validation';
import { Booking } from '../bookings/booking.model';
import { MechanicProfile, type IMechanicProfile } from '../mechanics/mechanic.model';
import { reviewVerification } from '../mechanics/mechanics.service';
import { Certification, VerificationDocument } from '../mechanics/verification.model';
import { Review } from '../reviews/review.model';
import { SupportRequest } from '../requests/request.model';
import { User } from '../users/user.model';
import { createAdminRouter } from './core/admin-router';
import { auditFor, notesFor, recordAudit } from './core/audit';
import { filterValue, iso, listQuery, listResponse, searchRegex, skip, type ListQuery } from './core/list';
import { catalogNames, mechanicById, toMechanics, toRatings, toSupportRequests, toVerificationApplications } from './core/mappers';
import { restrictAccount } from './users.routes';

const reasonBody = z.object({ reason: z.string().trim().min(1, 'Choose a reason.').max(300), note: z.string().trim().max(1000).optional() });

/** Profile-side filter for an admin verification status. */
function verificationMatch(status?: string): Record<string, unknown> {
  switch (status) {
    case 'not_submitted':
      return { verificationStatus: 'incomplete' };
    case 'pending':
      return { verificationStatus: 'pending', 'review.reviewerId': null };
    case 'in_review':
      return { verificationStatus: 'pending', 'review.reviewerId': { $ne: null } };
    case 'approved':
      return { verificationStatus: 'verified' };
    case 'rejected':
      return { verificationStatus: 'rejected' };
    default:
      return {};
  }
}

const PROFILE_SORTS: Record<string, string> = {
  ratingAvg: 'stats.avgRating',
  ratingCount: 'stats.ratingCount',
  helpfulCount: 'stats.helpfulCount',
  requestsHelped: 'stats.requestsHelped',
  yearsExperience: 'yearsExperience',
  joinedAt: 'createdAt',
  name: 'displayName',
  workshopName: 'workshopName',
  lastActiveAt: 'user.lastLoginAt',
  submittedAt: 'onboarding.submittedAt',
};

/** Mechanic profiles joined with their account, filtered/sorted/paged in MongoDB. */
async function queryProfiles(q: ListQuery, match: Record<string, unknown>, defaultSort: string) {
  const now = new Date();
  const status = filterValue(q, 'status');
  const preset = filterValue(q, 'preset');
  const userMatch: Record<string, unknown>[] = [{ 'user.status': { $ne: 'deleted' } }];
  const restricted = { $or: [{ 'user.status': 'blocked' }, { 'user.status': 'suspended', 'user.suspendedUntil': { $gt: now } }] };
  if (status === 'active') userMatch.push({ $nor: [restricted] });
  else if (status === 'suspended') userMatch.push({ 'user.status': 'suspended', 'user.suspendedUntil': { $gt: now } });
  else if (status === 'blocked') userMatch.push({ 'user.status': 'blocked' });
  if (preset === 'restricted') userMatch.push(restricted);
  const rx = searchRegex(q.q);
  if (rx) {
    userMatch.push({
      $or: [
        { displayName: rx },
        { workshopName: rx },
        { cityLabel: rx },
        { 'user.email': rx },
        { 'user.phone': rx },
        ...(Types.ObjectId.isValid(q.q!) ? [{ userId: new Types.ObjectId(q.q!) }] : []),
      ],
    });
  }
  const [field, dir] = (q.sort || defaultSort).split(':');
  const pipeline: PipelineStage[] = [
    { $match: match },
    { $lookup: { from: User.collection.name, localField: 'userId', foreignField: '_id', as: 'user' } },
    { $unwind: '$user' },
    { $match: { $and: userMatch } },
    { $sort: { [PROFILE_SORTS[field ?? ''] ?? 'createdAt']: dir === 'asc' ? 1 : -1, _id: 1 } },
    { $facet: { data: [{ $skip: skip(q) }, { $limit: q.pageSize }, { $project: { user: 0 } }], total: [{ $count: 'n' }] } },
  ];
  const [res] = await MechanicProfile.aggregate<{ data: IMechanicProfile[]; total: { n: number }[] }>(pipeline);
  return { rows: res?.data ?? [], total: res?.total[0]?.n ?? 0 };
}

async function loadMechanicUser(id: string) {
  const user = await User.findOne({ _id: id, role: 'mechanic' });
  if (!user || user.status === 'deleted') throw ApiError.notFound('Mechanic not found.', 'MECHANIC_NOT_FOUND');
  return user;
}

// ─── Mechanics directory ───────────────────────────────────────

const mechanics = createAdminRouter('/mechanics');

mechanics.get('', {
  permission: 'mechanics.view',
  query: listQuery,
  handler: async ({ query }) => {
    const match: Record<string, unknown> = { ...verificationMatch(filterValue(query, 'verificationStatus')) };
    const trade = filterValue(query, 'tradeId');
    if (trade) match.trade = trade;
    const cityId = filterValue(query, 'cityId');
    if (cityId && Types.ObjectId.isValid(cityId)) match.cityId = new Types.ObjectId(cityId);
    const featured = filterValue(query, 'featured');
    if (featured) match.featured = featured === 'true';
    const preset = filterValue(query, 'preset');
    if (preset === 'pending_verification') match.verificationStatus = 'pending';
    if (preset === 'featured') match.featured = true;
    if (preset === 'low_ratings') Object.assign(match, { 'stats.avgRating': { $lt: 4 }, 'stats.ratingCount': { $gt: 0 } });

    const now = new Date();
    const [{ rows, total }, names, totals] = await Promise.all([
      queryProfiles(query, match, 'joinedAt:desc'),
      catalogNames(),
      Promise.all([
        MechanicProfile.countDocuments(),
        MechanicProfile.countDocuments({ verificationStatus: 'verified' }),
        MechanicProfile.countDocuments({ verificationStatus: 'pending' }),
        MechanicProfile.countDocuments({ featured: true }),
        User.countDocuments({ role: 'mechanic', $or: [{ status: 'blocked' }, { status: 'suspended', suspendedUntil: { $gt: now } }] }),
      ]),
    ]);
    return listResponse(await toMechanics(rows, names), total, query, {
      summary: {
        totalMechanics: totals[0],
        verifiedMechanics: totals[1],
        pendingVerification: totals[2],
        featuredCount: totals[3],
        restrictedCount: totals[4],
      },
    });
  },
});

mechanics.get('/:id', {
  permission: 'mechanics.view',
  params: idParams,
  handler: async ({ params }) => {
    const names = await catalogNames();
    const mechanic = await mechanicById(params.id, names);
    if (!mechanic) throw ApiError.notFound('Mechanic not found.', 'MECHANIC_NOT_FOUND');
    const profile = (await MechanicProfile.findOne({ userId: params.id }).lean())!;
    const requestIds = await Booking.distinct('requestId', { mechanicId: params.id, paidAt: { $ne: null } });
    const [requests, reviews] = await Promise.all([
      SupportRequest.find({ _id: { $in: requestIds } }).sort({ createdAt: -1 }).limit(50).lean(),
      Review.find({ mechanicId: params.id }).sort({ createdAt: -1 }).limit(50).lean(),
    ]);
    return {
      mechanic,
      requests: await toSupportRequests(requests, names),
      ratings: await toRatings(reviews),
      verifications: profile.verificationStatus === 'incomplete' ? [] : await toVerificationApplications([profile], names),
      notes: await notesFor('mechanic', params.id),
      audit: await auditFor('mechanic', params.id),
    };
  },
});

mechanics.post('/:id/feature', {
  permission: 'mechanics.feature',
  params: idParams,
  body: z.object({ durationDays: z.number().int().min(1).max(365).default(30), note: z.string().trim().max(1000).optional() }),
  handler: async ({ req, params, body }) => {
    const profile = await MechanicProfile.findOne({ userId: params.id });
    if (!profile) throw ApiError.notFound('Mechanic not found.', 'MECHANIC_NOT_FOUND');
    if (profile.verificationStatus !== 'verified')
      throw ApiError.conflict('Only verified mechanics can be featured.', 'NOT_VERIFIED');
    const before = { featured: profile.featured, featuredUntil: iso(profile.featuredUntil) };
    profile.featured = true;
    profile.featuredUntil = new Date(Date.now() + body.durationDays * 86_400_000);
    await profile.save();
    await recordAudit(req, {
      action: 'mechanic.featured',
      targetType: 'mechanic',
      targetId: params.id,
      targetLabel: profile.displayName,
      note: body.note,
      before,
      after: { featured: true, featuredUntil: iso(profile.featuredUntil) },
    });
    return mechanicById(params.id);
  },
});

mechanics.post('/:id/unfeature', {
  permission: 'mechanics.feature',
  params: idParams,
  body: z.object({ note: z.string().trim().max(1000).optional() }),
  handler: async ({ req, params, body }) => {
    const profile = await MechanicProfile.findOne({ userId: params.id });
    if (!profile) throw ApiError.notFound('Mechanic not found.', 'MECHANIC_NOT_FOUND');
    const before = { featured: profile.featured, featuredUntil: iso(profile.featuredUntil) };
    profile.featured = false;
    profile.featuredUntil = null;
    await profile.save();
    await recordAudit(req, {
      action: 'mechanic.unfeatured',
      targetType: 'mechanic',
      targetId: params.id,
      targetLabel: profile.displayName,
      note: body.note,
      before,
      after: { featured: false, featuredUntil: null },
    });
    return mechanicById(params.id);
  },
});

for (const action of ['suspend', 'block', 'unblock'] as const) {
  mechanics.post(`/:id/${action}`, {
    permission: 'mechanics.block',
    params: idParams,
    body: action === 'suspend' ? reasonBody.extend({ durationDays: z.number().int().min(1).max(365).default(7) }) : reasonBody,
    handler: async ({ req, params, body }) => {
      const user = await loadMechanicUser(params.id);
      await restrictAccount(req, user, action, body as { reason: string; note?: string; durationDays?: number });
      return mechanicById(params.id);
    },
  });
}

// ─── Verification center ───────────────────────────────────────

const verifications = createAdminRouter('/verifications');

verifications.get('/expiring', {
  permission: 'verifications.view',
  query: listQuery,
  handler: async ({ query }) => {
    const horizon = new Date(Date.now() + 60 * 86_400_000);
    const filter: Record<string, unknown> = { expiresAt: { $ne: null, $lte: horizon }, status: { $in: ['verified', 'pending'] } };
    const rows = await Certification.find(filter).sort({ expiresAt: 1 }).lean();
    const profiles = await MechanicProfile.find({ userId: { $in: rows.map((c) => c.mechanicId) } }).lean();
    const byUser = new Map(profiles.map((p) => [String(p.userId), p]));
    const names = await catalogNames();
    const rx = searchRegex(query.q);
    const items = rows
      .map((c) => {
        const p = byUser.get(String(c.mechanicId));
        return {
          id: String(c._id),
          mechanicId: String(c.mechanicId),
          mechanicName: p?.displayName ?? 'Mechanic',
          workshopName: p?.workshopName ?? '',
          tradeName: p?.trade ? (names.trades.get(p.trade) ?? p.trade) : '',
          certificationName: c.name,
          certificateNumber: null,
          issuingBody: '',
          expiresAt: iso(c.expiresAt)!,
          daysRemaining: Math.ceil((+c.expiresAt! - Date.now()) / 86_400_000),
          fileUrl: null,
        };
      })
      .filter((x) => !rx || rx.test(x.mechanicName) || rx.test(x.workshopName) || rx.test(x.certificationName));
    const start = (query.page - 1) * query.pageSize;
    return listResponse(items.slice(start, start + query.pageSize), items.length, query);
  },
});

verifications.get('', {
  permission: 'verifications.view',
  query: listQuery,
  handler: async ({ req, query }) => {
    const status = filterValue(query, 'status');
    const match: Record<string, unknown> = status ? verificationMatch(status) : { verificationStatus: { $ne: 'incomplete' } };
    const trade = filterValue(query, 'tradeId');
    if (trade) match.trade = trade;
    const claimedBy = filterValue(query, 'claimedBy');
    if (claimedBy === 'me') match['review.reviewerId'] = new Types.ObjectId(req.admin!.id);
    if (claimedBy === 'unassigned') match['review.reviewerId'] = null;
    const hasWriteIn = filterValue(query, 'hasWriteIn');
    if (hasWriteIn) {
      const ids = await Certification.distinct('mechanicId', { $or: [{ slug: null }, { slug: { $exists: false } }] });
      match.userId = hasWriteIn === 'true' ? { $in: ids } : { $nin: ids };
    }
    const soon = new Date(Date.now() + 30 * 86_400_000);
    const [{ rows, total }, names, summary] = await Promise.all([
      queryProfiles(query, match, 'submittedAt:desc'),
      catalogNames(),
      Promise.all([
        MechanicProfile.countDocuments({ verificationStatus: 'pending', 'review.reviewerId': null }),
        MechanicProfile.countDocuments({ verificationStatus: 'pending', 'review.reviewerId': { $ne: null } }),
        Certification.countDocuments({ expiresAt: { $ne: null, $lte: soon }, status: 'verified' }),
        MechanicProfile.countDocuments({ verificationStatus: 'verified' }),
      ]),
    ]);
    return listResponse(await toVerificationApplications(rows, names), total, query, {
      summary: { pendingReview: summary[0], underReview: summary[1], expiringSoon: summary[2], approvedTotal: summary[3] },
    });
  },
});

async function application(id: string) {
  const profile = await MechanicProfile.findOne({ userId: id }).lean();
  if (!profile || profile.verificationStatus === 'incomplete')
    throw ApiError.notFound('Verification application not found.', 'APPLICATION_NOT_FOUND');
  return (await toVerificationApplications([profile], await catalogNames()))[0]!;
}

verifications.get('/:id', {
  permission: 'verifications.view',
  params: idParams,
  handler: async ({ params }) => ({
    application: await application(params.id),
    mechanic: await mechanicById(params.id),
    notes: await notesFor('verification', params.id),
    audit: [...(await auditFor('verification', params.id)), ...(await auditFor('mechanic', params.id))].sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    ),
  }),
});

/** Loads an open application that the signed-in reviewer has claimed. */
async function claimedProfile(id: string, adminId: string) {
  const profile = await MechanicProfile.findOne({ userId: id });
  if (!profile || profile.verificationStatus === 'incomplete')
    throw ApiError.notFound('Verification application not found.', 'APPLICATION_NOT_FOUND');
  if (profile.verificationStatus !== 'pending')
    throw ApiError.conflict('This application already has a final decision.', 'APPLICATION_CLOSED');
  if (String(profile.review?.reviewerId ?? '') !== adminId)
    throw ApiError.conflict(
      profile.review?.reviewerName
        ? `${profile.review.reviewerName} is reviewing this application. It must be released before you can change it.`
        : 'Claim this application before reviewing it.',
      'CLAIM_REQUIRED',
    );
  return profile;
}

verifications.post('/:id/claim', {
  permission: 'verifications.review',
  params: idParams,
  handler: async ({ req, admin, params }) => {
    const profile = await MechanicProfile.findOne({ userId: params.id });
    if (!profile || profile.verificationStatus === 'incomplete')
      throw ApiError.notFound('Verification application not found.', 'APPLICATION_NOT_FOUND');
    if (profile.verificationStatus !== 'pending')
      throw ApiError.conflict('This application already has a final decision.', 'APPLICATION_CLOSED');
    const current = profile.review?.reviewerId ? String(profile.review.reviewerId) : null;
    if (current && current !== admin.id)
      throw ApiError.conflict(`${profile.review.reviewerName ?? 'Another reviewer'} has already claimed this application.`, 'ALREADY_CLAIMED');
    if (!current) {
      // Atomic so two reviewers can't claim at once.
      const res = await MechanicProfile.updateOne(
        { userId: params.id, verificationStatus: 'pending', 'review.reviewerId': null },
        { 'review.reviewerId': admin.id, 'review.reviewerName': admin.name, 'review.claimedAt': new Date() },
      );
      if (!res.modifiedCount) throw ApiError.conflict('Another reviewer has just claimed this application.', 'ALREADY_CLAIMED');
      await recordAudit(req, {
        action: 'verification.claimed',
        targetType: 'verification',
        targetId: params.id,
        targetLabel: profile.displayName,
        before: { status: 'pending', assignedReviewerName: null },
        after: { status: 'in_review', assignedReviewerName: admin.name },
      });
    }
    return application(params.id);
  },
});

verifications.post('/:id/unclaim', {
  permission: 'verifications.review',
  params: idParams,
  handler: async ({ req, admin, params }) => {
    const profile = await MechanicProfile.findOne({ userId: params.id });
    if (!profile) throw ApiError.notFound('Verification application not found.', 'APPLICATION_NOT_FOUND');
    if (profile.verificationStatus !== 'pending')
      throw ApiError.conflict('This application already has a final decision.', 'APPLICATION_CLOSED');
    if (!profile.review?.reviewerId) throw ApiError.conflict('This application is not claimed.', 'NOT_CLAIMED');
    const mine = String(profile.review.reviewerId) === admin.id;
    if (!mine && !admin.permissions.includes('verifications.approve'))
      throw ApiError.conflict(`${profile.review.reviewerName} is reviewing this application.`, 'NOT_YOUR_CLAIM');
    const before = profile.review.reviewerName;
    profile.review.reviewerId = null;
    profile.review.reviewerName = null;
    profile.review.claimedAt = null;
    await profile.save();
    await recordAudit(req, {
      action: 'verification.released',
      targetType: 'verification',
      targetId: params.id,
      targetLabel: profile.displayName,
      before: { status: 'in_review', assignedReviewerName: before },
      after: { status: 'pending', assignedReviewerName: null },
    });
    return application(params.id);
  },
});

const CHECKLIST_KEYS = ['nameMatches', 'documentLegible', 'notExpired', 'numberFormatPlausible', 'matchesClaimedTrade'] as const;

verifications.post('/:id/checklist', {
  permission: 'verifications.review',
  params: idParams,
  body: z.object({ checklist: z.object(Object.fromEntries(CHECKLIST_KEYS.map((k) => [k, z.boolean().optional()]))) }),
  handler: async ({ admin, params, body }) => {
    const profile = await claimedProfile(params.id, admin.id);
    const entries = Object.entries(body.checklist).filter(([, v]) => typeof v === 'boolean');
    if (!entries.length) throw ApiError.badRequest('Provide at least one checklist result.', 'VALIDATION_ERROR');
    for (const [k, v] of entries) (profile.review.checklist as Record<string, boolean>)[k] = v as boolean;
    profile.markModified('review.checklist');
    await profile.save();
    return application(params.id);
  },
});

verifications.post('/:id/documents/:documentId/status', {
  permission: 'verifications.review',
  params: idParams.extend({ documentId: z.string().regex(/^[a-f\d]{24}$/i) }),
  body: z.object({
    status: z.enum(['verified', 'rejected']),
    reason: z.string().trim().max(300).optional(),
    note: z.string().trim().max(1000).optional(),
  }),
  handler: async ({ req, admin, params, body }) => {
    const profile = await claimedProfile(params.id, admin.id);
    if (body.status === 'rejected' && !body.reason) throw ApiError.badRequest('A rejection reason is required.', 'VALIDATION_ERROR');
    const update = {
      status: body.status,
      reviewedAt: new Date(),
      note: body.status === 'rejected' ? [body.reason, body.note].filter(Boolean).join(' — ') : (body.note ?? null),
    };
    const doc =
      (await VerificationDocument.findOneAndUpdate({ _id: params.documentId, mechanicId: params.id }, { ...update, reviewedBy: admin.id })) ??
      (await Certification.findOneAndUpdate({ _id: params.documentId, mechanicId: params.id }, update));
    if (!doc) throw ApiError.notFound('Document not found.', 'DOCUMENT_NOT_FOUND');
    await recordAudit(req, {
      action: body.status === 'verified' ? 'verification.document_verified' : 'verification.document_rejected',
      targetType: 'verification',
      targetId: params.id,
      targetLabel: profile.displayName,
      reason: body.status === 'rejected' ? body.reason : 'Document checked and accepted',
      note: body.note,
      before: { status: doc.status },
      after: { status: body.status },
    });
    return application(params.id);
  },
});

verifications.post('/:id/approve', {
  permission: 'verifications.approve',
  params: idParams,
  body: z.object({ note: z.string().trim().max(1000).optional() }),
  handler: async ({ req, admin, params, body }) => {
    const profile = await claimedProfile(params.id, admin.id);
    const rejectedDocs =
      (await VerificationDocument.countDocuments({ mechanicId: params.id, status: 'rejected' })) +
      (await Certification.countDocuments({ mechanicId: params.id, status: 'rejected' }));
    if (rejectedDocs)
      throw ApiError.conflict('Some documents are rejected. Reject the application or re-check those documents.', 'DOCUMENTS_REJECTED');
    const complete = CHECKLIST_KEYS.every((k) => profile.review.checklist[k]);
    if (!complete && !body.note)
      throw ApiError.badRequest('Explain why you are approving with an incomplete checklist.', 'OVERRIDE_NOTE_REQUIRED');
    await reviewVerification(params.id, { approve: true, reviewedBy: admin.id });
    await MechanicProfile.updateOne({ userId: params.id }, { 'review.reviewedAt': new Date() });
    await recordAudit(req, {
      action: 'verification.approved',
      targetType: 'verification',
      targetId: params.id,
      targetLabel: profile.displayName,
      note: body.note,
      before: { status: 'in_review' },
      after: { status: 'approved' },
    });
    return application(params.id);
  },
});

verifications.post('/:id/reject', {
  permission: 'verifications.approve',
  params: idParams,
  body: reasonBody,
  handler: async ({ req, admin, params, body }) => {
    const profile = await claimedProfile(params.id, admin.id);
    await reviewVerification(params.id, { approve: false, reason: body.reason, reviewedBy: admin.id });
    await MechanicProfile.updateOne({ userId: params.id }, { 'review.reviewedAt': new Date() });
    await recordAudit(req, {
      action: 'verification.rejected',
      targetType: 'verification',
      targetId: params.id,
      targetLabel: profile.displayName,
      reason: body.reason,
      note: body.note,
      before: { status: 'in_review' },
      after: { status: 'rejected' },
    });
    return application(params.id);
  },
});

export { mechanics as mechanicsRouter, verifications as verificationsRouter };
