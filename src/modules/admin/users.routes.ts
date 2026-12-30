import { Types, type PipelineStage } from 'mongoose';
import { z } from 'zod';
import { ApiError } from '../../utils/errors';
import { email, idParams } from '../../utils/validation';
import { deleteAccount, forgotPassword } from '../auth/auth.service';
import { revokeAllSessions, Session } from '../auth/tokens';
import { CatalogItem } from '../catalog/catalog.model';
import { Conversation } from '../chat/chat.model';
import { refreshMechanicListing } from '../mechanics/listing';
import { Payment } from '../payments/payment.model';
import { Report } from '../reports/report.model';
import { SupportRequest } from '../requests/request.model';
import { Review } from '../reviews/review.model';
import { User, type IUser } from '../users/user.model';
import { createAdminRouter } from './core/admin-router';
import { auditFor, notesFor, recordAudit } from './core/audit';
import { filterValue, iso, listQuery, listResponse, searchRegex, skip, type ListQuery } from './core/list';
import {
  accountStatus,
  catalogNames,
  displayName,
  toAppUser,
  toConversations,
  toRatings,
  toSupportRequests,
  toTransactions,
} from './core/mappers';
import { toReports } from './core/report-mapper';

const reasonBody = z.object({ reason: z.string().trim().min(1, 'Choose a reason.').max(300), note: z.string().trim().max(1000).optional() });

/** Status filter that treats an expired suspension as active. */
function statusFilter(status?: string): Record<string, unknown> {
  const now = new Date();
  switch (status) {
    case 'active':
      return { $or: [{ status: 'active' }, { status: 'suspended', suspendedUntil: { $lte: now } }] };
    case 'suspended':
      return { status: 'suspended', suspendedUntil: { $gt: now } };
    case 'blocked':
    case 'deleted':
      return { status };
    default:
      return { status: { $ne: 'deleted' } };
  }
}

/** Shared by the Car Owners and Mechanics lists: filter, request counts, sort, page. */
export async function queryAccounts(role: 'customer' | 'mechanic', q: ListQuery, extraMatch: Record<string, unknown> = {}) {
  const and: Record<string, unknown>[] = [{ role }, statusFilter(filterValue(q, 'status')), extraMatch];
  const cityId = filterValue(q, 'cityId');
  if (cityId && Types.ObjectId.isValid(cityId)) and.push({ cityId: new Types.ObjectId(cityId) });
  const method = filterValue(q, 'signUpMethod');
  if (method === 'google' || method === 'apple') and.push({ 'authProviders.provider': method });
  if (method === 'email') and.push({ 'authProviders.0': { $exists: false }, email: { $type: 'string' } });
  if (method === 'phone') and.push({ 'authProviders.0': { $exists: false }, email: { $exists: false } });
  const from = filterValue(q, 'joinedFrom');
  const to = filterValue(q, 'joinedTo');
  if (from) and.push({ createdAt: { $gte: new Date(from) } });
  if (to) and.push({ createdAt: { $lte: new Date(new Date(to).getTime() + 86_399_999) } });
  if (filterValue(q, 'preset') === 'new_week') and.push({ createdAt: { $gte: new Date(Date.now() - 7 * 86_400_000) } });
  const rx = searchRegex(q.q);
  if (rx) and.push({ $or: [{ fullName: rx }, { email: rx }, { phone: rx }, ...(Types.ObjectId.isValid(q.q!) ? [{ _id: new Types.ObjectId(q.q!) }] : [])] });

  const countField = role === 'customer' ? 'customerId' : 'mechanicId';
  const countFrom = role === 'customer' ? SupportRequest.collection.name : 'bookings';
  const [field, dir] = (q.sort || 'joinedAt:desc').split(':');
  const sortPath =
    { joinedAt: 'createdAt', name: 'fullName', lastActiveAt: 'lastLoginAt', requestsCount: 'requestsCount', status: 'status' }[field ?? ''] ??
    'createdAt';
  const pipeline: PipelineStage[] = [
    { $match: { $and: and } },
    {
      $lookup: {
        from: countFrom,
        let: { u: '$_id' },
        pipeline: [
          { $match: { $expr: { $eq: [`$${countField}`, '$$u'] }, ...(role === 'mechanic' ? { paidAt: { $ne: null } } : {}) } },
          { $count: 'n' },
        ],
        as: 'rc',
      },
    },
    { $addFields: { requestsCount: { $ifNull: [{ $first: '$rc.n' }, 0] } } },
    ...(filterValue(q, 'preset') === 'no_requests' ? [{ $match: { requestsCount: 0 } }] : []),
    { $sort: { [sortPath]: dir === 'asc' ? 1 : -1, _id: 1 } },
    { $facet: { data: [{ $skip: skip(q) }, { $limit: q.pageSize }], total: [{ $count: 'n' }] } },
  ];
  const [res] = await User.aggregate<{ data: (IUser & { requestsCount: number })[]; total: { n: number }[] }>(pipeline);
  return { rows: res?.data ?? [], total: res?.total[0]?.n ?? 0 };
}

async function loadCustomer(id: string) {
  const user = await User.findOne({ _id: id, role: 'customer' }).select('+fcmTokens');
  if (!user || user.status === 'deleted') throw ApiError.notFound('Car owner account was not found.', 'USER_NOT_FOUND');
  return user;
}

/** Shared moderation actions (also used for mechanics). */
export async function restrictAccount(
  req: Parameters<typeof recordAudit>[0],
  user: InstanceType<typeof User>,
  action: 'suspend' | 'block' | 'unblock',
  input: { reason: string; note?: string; durationDays?: number },
) {
  const targetType = user.role === 'mechanic' ? 'mechanic' : 'user';
  const before = { status: accountStatus(user), suspendedUntil: iso(user.suspendedUntil) };
  if (action === 'suspend') {
    const days = input.durationDays ?? 7;
    user.status = 'suspended';
    user.suspendedUntil = new Date(Date.now() + days * 86_400_000);
    user.restrictionReason = input.reason;
  } else if (action === 'block') {
    user.status = 'blocked';
    user.suspendedUntil = null;
    user.restrictionReason = input.reason;
  } else {
    if (user.status !== 'blocked' && user.status !== 'suspended')
      throw ApiError.conflict('This account is not restricted.', 'NOT_RESTRICTED');
    user.status = 'active';
    user.suspendedUntil = null;
    user.restrictionReason = null;
  }
  await user.save();
  if (action !== 'unblock') await revokeAllSessions(user._id);
  if (user.role === 'mechanic') await refreshMechanicListing(user._id);
  await recordAudit(req, {
    action: `${targetType}.${action === 'suspend' ? `suspended_${input.durationDays ?? 7}d` : action === 'block' ? 'blocked' : 'restored'}`,
    targetType,
    targetId: String(user._id),
    targetLabel: `${user.fullName}${user.email ? ` (${user.email})` : ''}`,
    reason: input.reason,
    note: input.note,
    before,
    after: { status: accountStatus(user), suspendedUntil: iso(user.suspendedUntil) },
  });
}

export async function loginHistory(userId: string | Types.ObjectId, method: string) {
  const sessions = await Session.find({ userId }).sort({ createdAt: -1 }).limit(20).lean();
  return sessions.map((s) => ({
    id: String(s._id),
    ip: s.ip ?? '',
    location: '—',
    device: s.userAgent ?? 'App',
    method,
    createdAt: iso((s as { createdAt?: Date }).createdAt ?? s.expiresAt)!,
  }));
}

const r = createAdminRouter('/users');

r.get('', {
  permission: 'users.view',
  query: listQuery,
  handler: async ({ query }) => {
    const [{ rows, total }, names, summary] = await Promise.all([queryAccounts('customer', query), catalogNames(), usersSummary()]);
    return listResponse(
      rows.map((u) => toAppUser(u, names, { requestsCount: u.requestsCount })),
      total,
      query,
      { summary },
    );
  },
});

async function usersSummary() {
  const now = new Date();
  const base = { role: 'customer' as const, status: { $ne: 'deleted' as const } };
  const [totalUsers, restrictedUsers, newThisWeek, withRequests] = await Promise.all([
    User.countDocuments(base),
    User.countDocuments({ role: 'customer', $or: [{ status: 'blocked' }, { status: 'suspended', suspendedUntil: { $gt: now } }] }),
    User.countDocuments({ ...base, createdAt: { $gte: new Date(Date.now() - 7 * 86_400_000) } }),
    SupportRequest.distinct('customerId'),
  ]);
  return {
    totalUsers,
    activeUsers: totalUsers - restrictedUsers,
    newThisWeek,
    restrictedUsers,
    noRequestsUsers: Math.max(0, totalUsers - withRequests.length),
  };
}

r.get('/:id', {
  permission: 'users.view',
  params: idParams,
  handler: async ({ params }) => {
    const user = await loadCustomer(params.id);
    const names = await catalogNames();
    const [requests, convs, reviews, reportsBy, reportsAgainst, payments, requestsCount] = await Promise.all([
      SupportRequest.find({ customerId: user._id }).sort({ createdAt: -1 }).limit(50).lean(),
      Conversation.find({ customerId: user._id }).sort({ lastMessageAt: -1 }).limit(50).lean(),
      Review.find({ customerId: user._id }).sort({ createdAt: -1 }).limit(50).lean(),
      Report.find({ reporterId: user._id }).sort({ createdAt: -1 }).limit(50).lean(),
      Report.find({ targetOwnerId: user._id }).sort({ createdAt: -1 }).limit(50).lean(),
      Payment.find({ customerId: user._id, status: { $ne: 'requires_payment' } }).sort({ createdAt: -1 }).limit(50).lean(),
      SupportRequest.countDocuments({ customerId: user._id }),
    ]);
    const txs = await toTransactions(payments);
    const reqTitles = new Map(requests.map((x) => [String(x._id), x.title]));
    return {
      user: toAppUser(user.toObject(), names, { requestsCount }),
      requests: await toSupportRequests(requests, names),
      conversations: await toConversations(convs),
      ratingsGiven: await toRatings(reviews),
      reportsByUser: await toReports(reportsBy),
      reportsAgainstUser: await toReports(reportsAgainst),
      payments: txs.map((t) => ({
        id: t.id,
        requestId: t.requestId,
        requestTitle: reqTitles.get(t.requestId) ?? t.tierName,
        mechanicId: t.mechanicId,
        mechanicName: t.mechanicName,
        tierName: t.tierName,
        amountCents: t.amountCents,
        status: t.status,
        stripeRef: t.stripeReference,
        createdAt: t.createdAt,
      })),
      loginHistory: await loginHistory(user._id, toAppUser(user.toObject(), names).signUpMethod),
      notes: await notesFor('user', params.id),
      audit: await auditFor('user', params.id),
    };
  },
});

r.patch('/:id', {
  permission: 'users.edit',
  params: idParams,
  body: z.object({
    name: z.string().trim().min(2).max(80),
    displayName: z.string().trim().max(40).optional(),
    email,
    phone: z.string().trim().min(7).max(30),
    cityId: z.string().min(1),
  }),
  handler: async ({ req, params, body }) => {
    const user = await loadCustomer(params.id);
    const city = Types.ObjectId.isValid(body.cityId) ? await CatalogItem.findOne({ _id: body.cityId, type: 'city' }).lean() : null;
    if (!city) throw ApiError.badRequest('Select a city.', 'INVALID_CITY');
    if (body.email !== user.email && (await User.exists({ email: body.email, _id: { $ne: user._id } })))
      throw ApiError.conflict('Another account already uses this email.', 'EMAIL_TAKEN');
    if (body.phone !== user.phone && (await User.exists({ phone: body.phone, _id: { $ne: user._id } })))
      throw ApiError.conflict('Another account already uses this phone number.', 'PHONE_TAKEN');
    const before = { name: user.fullName, email: user.email, phone: user.phone, cityId: String(user.cityId ?? '') };
    if (body.email !== user.email) user.emailVerified = false;
    if (body.phone !== user.phone) user.phoneVerified = false;
    user.fullName = body.name;
    user.email = body.email;
    user.phone = body.phone;
    user.cityId = city._id;
    await user.save();
    await recordAudit(req, {
      action: 'user.profile_updated',
      targetType: 'user',
      targetId: params.id,
      targetLabel: `${user.fullName} (${user.email})`,
      before,
      after: { name: user.fullName, email: user.email, phone: user.phone, cityId: String(user.cityId) },
    });
    return toAppUser(user.toObject(), await catalogNames(), { requestsCount: await SupportRequest.countDocuments({ customerId: user._id }) });
  },
});

r.post('/:id/suspend', {
  permission: 'users.block',
  params: idParams,
  body: reasonBody.extend({ durationDays: z.union([z.literal(1), z.literal(7), z.literal(30)]).default(7) }),
  handler: async ({ req, params, body }) => {
    const user = await loadCustomer(params.id);
    await restrictAccount(req, user, 'suspend', body);
    return toAppUser(user.toObject(), await catalogNames());
  },
});

r.post('/:id/block', {
  permission: 'users.block',
  params: idParams,
  body: reasonBody,
  handler: async ({ req, params, body }) => {
    const user = await loadCustomer(params.id);
    await restrictAccount(req, user, 'block', body);
    return toAppUser(user.toObject(), await catalogNames());
  },
});

r.post('/:id/unblock', {
  permission: 'users.block',
  params: idParams,
  body: reasonBody,
  handler: async ({ req, params, body }) => {
    const user = await loadCustomer(params.id);
    await restrictAccount(req, user, 'unblock', body);
    return toAppUser(user.toObject(), await catalogNames());
  },
});

r.post('/bulk-block', {
  permission: 'users.block',
  body: reasonBody.extend({ ids: z.array(z.string().regex(/^[a-f\d]{24}$/i)).min(1).max(200) }),
  handler: async ({ req, body }) => {
    let updatedCount = 0;
    for (const id of body.ids) {
      const user = await User.findOne({ _id: id, role: 'customer', status: { $nin: ['blocked', 'deleted'] } });
      if (!user) continue;
      await restrictAccount(req, user, 'block', body);
      updatedCount += 1;
    }
    return { updatedCount };
  },
});

r.post('/:id/force-signout', {
  permission: 'users.block',
  params: idParams,
  handler: async ({ req, params }) => {
    const user = await loadCustomer(params.id);
    await revokeAllSessions(user._id);
    await recordAudit(req, { action: 'user.forced_signout', targetType: 'user', targetId: params.id, targetLabel: user.fullName });
    return { ok: true };
  },
});

r.post('/:id/send-password-reset', {
  permission: 'users.edit',
  params: idParams,
  handler: async ({ req, params }) => {
    const user = await loadCustomer(params.id);
    if (!user.email) throw ApiError.badRequest('This account has no email address.', 'NO_EMAIL');
    await forgotPassword(user.email);
    await recordAudit(req, { action: 'user.password_reset_sent', targetType: 'user', targetId: params.id, targetLabel: user.email });
    return { ok: true };
  },
});

r.delete('/:id', {
  permission: 'users.delete',
  params: idParams,
  body: reasonBody,
  handler: async ({ req, params, body }) => {
    const user = await loadCustomer(params.id);
    const snapshot = { name: user.fullName, email: user.email, phone: user.phone, status: user.status };
    await deleteAccount(params.id, undefined, { byAdmin: true });
    await recordAudit(req, {
      action: 'user.deleted_anonymized',
      targetType: 'user',
      targetId: params.id,
      targetLabel: `${snapshot.name}${snapshot.email ? ` (${snapshot.email})` : ''}`,
      reason: body.reason,
      note: body.note,
      before: snapshot,
    });
    return { ok: true };
  },
});

export default r;
export { reasonBody, displayName };
