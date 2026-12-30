import { Types } from 'mongoose';
import { z } from 'zod';
import { logger } from '../../config/logger';
import { storage } from '../../services/storage';
import { ApiError } from '../../utils/errors';
import { idParams } from '../../utils/validation';
import { Booking } from '../bookings/booking.model';
import { adminCancelBooking } from '../bookings/bookings.service';
import { Conversation, Message, type IMessage } from '../chat/chat.model';
import { refreshMechanicListing } from '../mechanics/listing';
import { MechanicProfile } from '../mechanics/mechanic.model';
import { Media } from '../media/media.model';
import { RefundCase } from '../refunds/refund.model';
import { SupportRequest } from '../requests/request.model';
import { Review } from '../reviews/review.model';
import { User } from '../users/user.model';
import { createAdminRouter } from './core/admin-router';
import { auditFor, notesFor, recordAudit } from './core/audit';
import { filterValue, iso, listQuery, listResponse, mongoSort, pageInMemory, searchRegex, skip } from './core/list';
import {
  avatarOf,
  catalogNames,
  displayName,
  loadUsers,
  mechanicById,
  refToAttachment,
  toAttachment,
  toConversations,
  toRatings,
  toSupportRequests,
} from './core/mappers';

const reasonBody = z.object({ reason: z.string().trim().min(1, 'Choose a reason.').max(300), note: z.string().trim().max(1000).optional() });

// ─── Support requests ───────────────────────────────────────────

const requests = createAdminRouter('/requests');

const ACTIVE_STATES = ['pending', 'accepted', 'declined', 'expired', 'disputed'];
const NEEDS_MECHANIC = ['pending', 'declined', 'expired'];

requests.get('', {
  permission: 'requests.view',
  query: listQuery,
  handler: async ({ query }) => {
    // Status is derived from bookings and refund cases, so rows are mapped first and filtered after.
    const filter: Record<string, unknown> = {};
    const urgency = filterValue(query, 'urgency');
    if (urgency) filter.urgency = urgency;
    const category = filterValue(query, 'categoryId');
    if (category) filter.category = category;
    const rx = searchRegex(query.q);
    if (rx) {
      const owners = await User.find({ role: 'customer', fullName: rx }, { _id: 1 }).limit(200).lean();
      filter.$or = [
        { title: rx },
        { 'vehicle.model': rx },
        { 'vehicle.make': rx },
        { customerId: { $in: owners.map((o) => o._id) } },
        ...(Types.ObjectId.isValid(query.q!) ? [{ _id: new Types.ObjectId(query.q!) }] : []),
      ];
    }
    const status = filterValue(query, 'status');
    const stage = filterValue(query, 'stage');
    // Cheap pre-filter on stored status before mapping.
    if (status === 'resolved') filter.status = 'resolved';
    if (status === 'cancelled') Object.assign(filter, { status: 'cancelled', removedAt: null });
    if (status === 'removed') filter.removedAt = { $ne: null };
    if (stage === 'unfinished' || stage === 'needs_mechanic' || (status && ACTIVE_STATES.includes(status)))
      Object.assign(filter, { status: { $in: ['open', 'in_progress'] }, removedAt: null });

    const names = await catalogNames();
    const rows = await SupportRequest.find(filter).sort({ createdAt: -1 }).limit(3000).lean();
    let mapped = await toSupportRequests(rows, names);
    if (status) mapped = mapped.filter((r) => r.status === status);
    if (stage === 'needs_mechanic') mapped = mapped.filter((r) => NEEDS_MECHANIC.includes(r.status));
    const page = pageInMemory(mapped, query, 'createdAt:desc');

    const [total, open, urgentOpen] = await Promise.all([
      SupportRequest.countDocuments({ removedAt: null }),
      SupportRequest.find({ status: { $in: ['open', 'in_progress'] }, removedAt: null }).lean(),
      SupportRequest.countDocuments({ status: { $in: ['open', 'in_progress'] }, urgency: 'urgent', removedAt: null }),
    ]);
    const openMapped = await toSupportRequests(open, names);
    return listResponse(page.data, page.total, query, {
      summary: {
        totalRequests: total,
        waitingRequests: openMapped.filter((r) => r.status === 'pending').length,
        activeRequests: openMapped.filter((r) => r.status === 'accepted').length,
        needsMechanicRequests: openMapped.filter((r) => NEEDS_MECHANIC.includes(r.status)).length,
        urgentOpenRequests: urgentOpen,
      },
    });
  },
});

async function requestRow(id: string) {
  const r = await SupportRequest.findById(id).lean();
  if (!r) throw ApiError.notFound('Support request not found.', 'REQUEST_NOT_FOUND');
  return { raw: r, row: (await toSupportRequests([r], await catalogNames()))[0]! };
}

requests.get('/:id', {
  permission: 'requests.view',
  params: idParams,
  handler: async ({ params }) => {
    const { row } = await requestRow(params.id);
    const booking = row.currentMechanicId
      ? await Booking.findOne({ requestId: params.id, mechanicId: row.currentMechanicId }).sort({ createdAt: -1 }).lean()
      : null;
    const conv = await Conversation.findOne({ requestId: params.id }).sort({ lastMessageAt: -1 }).lean();
    const review = booking ? await Review.findOne({ bookingId: booking._id }).lean() : null;
    return {
      request: row,
      mechanic: row.currentMechanicId ? await mechanicById(row.currentMechanicId) : null,
      conversation: conv ? (await toConversations([conv]))[0] : null,
      rating: review ? (await toRatings([review]))[0] : null,
      attachments: row.attachments,
      notes: await notesFor('request', params.id),
      audit: await auditFor('request', params.id),
      responseTargetMinutes: booking ? booking.service.replyWithinHours * 60 : null,
    };
  },
});

/** Customers choose and pay a mechanic themselves, so admins can't hand a request to someone else. */
requests.get('/:id/eligible-mechanics', { permission: 'requests.edit', params: idParams, handler: () => [] });
requests.post('/:id/reassign', {
  permission: 'requests.edit',
  params: idParams,
  handler: () => {
    throw ApiError.conflict(
      'Customers choose and pay their mechanic, so requests can’t be reassigned. Cancel the booking to refund the customer instead.',
      'NOT_SUPPORTED',
    );
  },
});

async function closeOpenBookings(requestId: string, reason: string) {
  const open = await Booking.find({ requestId, status: { $in: ['pending_payment', 'awaiting_mechanic', 'active'] } }).lean();
  for (const b of open) await adminCancelBooking(String(b._id), reason);
  return open.length;
}

requests.post('/:id/cancel', {
  permission: 'requests.edit',
  params: idParams,
  body: reasonBody,
  handler: async ({ req, params, body }) => {
    const { raw, row } = await requestRow(params.id);
    if (['resolved', 'cancelled', 'removed'].includes(row.status))
      throw ApiError.conflict('This request is already finished.', 'REQUEST_FINISHED');
    const cancelledBookings = await closeOpenBookings(params.id, body.reason);
    await SupportRequest.updateOne({ _id: raw._id }, { status: 'cancelled', cancelledAt: new Date(), activeBookingId: null });
    await recordAudit(req, {
      action: 'request.cancelled',
      targetType: 'request',
      targetId: params.id,
      targetLabel: raw.title,
      reason: body.reason,
      note: body.note,
      before: { status: row.status },
      after: { status: 'cancelled', refundedBookings: cancelledBookings },
    });
    return (await requestRow(params.id)).row;
  },
});

requests.delete('/:id', {
  permission: 'requests.remove',
  params: idParams,
  body: reasonBody,
  handler: async ({ req, params, body }) => {
    const { raw, row } = await requestRow(params.id);
    if (raw.removedAt) throw ApiError.conflict('This request has already been removed.', 'REQUEST_REMOVED');
    const cancelledBookings = await closeOpenBookings(params.id, body.reason);
    await SupportRequest.updateOne(
      { _id: raw._id },
      { removedAt: new Date(), activeBookingId: null, ...(raw.status === 'resolved' ? {} : { status: 'cancelled', cancelledAt: new Date() }) },
    );
    await recordAudit(req, {
      action: 'request.removed',
      targetType: 'request',
      targetId: params.id,
      targetLabel: raw.title,
      reason: body.reason,
      note: body.note,
      before: { status: row.status },
      after: { status: 'removed', refundedBookings: cancelledBookings },
    });
    return (await requestRow(params.id)).row;
  },
});

// ─── Conversations ──────────────────────────────────────────────

const conversations = createAdminRouter('/conversations');

conversations.get('', {
  permission: 'conversations.view_metadata',
  query: listQuery,
  handler: async ({ query }) => {
    const filter: Record<string, unknown> = {};
    const flagType = filterValue(query, 'flagType');
    if (flagType === 'any') filter['flags.0'] = { $exists: true };
    else if (flagType === 'none') filter['flags.0'] = { $exists: false };
    else if (flagType === 'contact') filter.flags = { $in: ['phone', 'email'] };
    else if (flagType) filter.flags = flagType;
    const review = filterValue(query, 'reviewState');
    if (review === 'no_flags') filter['flags.0'] = { $exists: false };
    if (review === 'needs_review') Object.assign(filter, { 'flags.0': { $exists: true }, flagsReviewed: false });
    if (review === 'reviewed') Object.assign(filter, { 'flags.0': { $exists: true }, flagsReviewed: true });
    const rx = searchRegex(query.q);
    if (rx) {
      const [users, reqs] = await Promise.all([
        User.find({ fullName: rx }, { _id: 1 }).limit(200).lean(),
        SupportRequest.find({ title: rx }, { _id: 1 }).limit(200).lean(),
      ]);
      const ids = users.map((u) => u._id);
      filter.$or = [
        { customerId: { $in: ids } },
        { mechanicId: { $in: ids } },
        { requestId: { $in: reqs.map((r) => r._id) } },
        ...(Types.ObjectId.isValid(query.q!) ? [{ _id: new Types.ObjectId(query.q!) }, { requestId: new Types.ObjectId(query.q!) }] : []),
      ];
    }
    const [rows, total, summary] = await Promise.all([
      Conversation.find(filter)
        .sort(mongoSort(query.sort, { lastActivityAt: 'lastMessageAt', createdAt: 'createdAt' }, { lastMessageAt: -1 }))
        .skip(skip(query))
        .limit(query.pageSize)
        .lean(),
      Conversation.countDocuments(filter),
      Promise.all([
        Conversation.countDocuments(),
        Conversation.countDocuments({ 'flags.0': { $exists: true }, flagsReviewed: false }),
        Conversation.countDocuments({ flags: 'off_platform_payment' }),
        Conversation.countDocuments({ flags: { $in: ['phone', 'email'] } }),
      ]),
    ]);
    return listResponse(await toConversations(rows), total, query, {
      summary: { totalConversations: summary[0], needsReview: summary[1], offPlatformPayment: summary[2], contactShared: summary[3] },
    });
  },
});

async function loadConversation(id: string) {
  const conv = await Conversation.findById(id).lean();
  if (!conv) throw ApiError.notFound('Conversation not found.', 'CONVERSATION_NOT_FOUND');
  return conv;
}

conversations.get('/:id', {
  permission: 'conversations.view_metadata',
  params: idParams,
  handler: async ({ params }) => {
    const conv = await loadConversation(params.id);
    const [users, profile, request, flagged, removed] = await Promise.all([
      loadUsers([conv.customerId, conv.mechanicId]),
      MechanicProfile.findOne({ userId: conv.mechanicId }, { workshopName: 1, cityLabel: 1 }).lean(),
      SupportRequest.findById(conv.requestId).lean(),
      Message.countDocuments({ conversationId: conv._id, 'flagReasons.0': { $exists: true } }),
      Message.countDocuments({ conversationId: conv._id, removedByAdminName: { $ne: null } }),
    ]);
    const owner = users.get(String(conv.customerId));
    const mech = users.get(String(conv.mechanicId));
    const reqRow = request ? (await toSupportRequests([request], await catalogNames()))[0] : null;
    return {
      conversation: (await toConversations([conv]))[0],
      owner: owner ? { id: String(owner._id), name: owner.fullName, avatarUrl: avatarOf(owner), detail: owner.email ?? owner.phone ?? '' } : null,
      mechanic: mech
        ? { id: String(mech._id), name: mech.fullName, avatarUrl: avatarOf(mech), detail: [profile?.workshopName, profile?.cityLabel].filter(Boolean).join(' · ') }
        : null,
      requestStatus: reqRow?.status ?? null,
      flaggedMessages: flagged,
      removedMessages: removed,
      notes: await notesFor('conversation', params.id),
      audit: await auditFor('conversation', params.id),
    };
  },
});

async function toMessages(conv: { _id: Types.ObjectId; customerId: Types.ObjectId; mechanicId: Types.ObjectId }, messages: IMessage[]) {
  const users = await loadUsers([conv.customerId, conv.mechanicId]);
  return Promise.all(
    messages.map(async (m) => {
      const sender = m.senderId ? users.get(String(m.senderId)) : undefined;
      const isMechanic = m.senderId && String(m.senderId) === String(conv.mechanicId);
      return {
        id: String(m._id),
        conversationId: String(m.conversationId),
        senderId: m.senderId ? String(m.senderId) : 'system',
        senderRole: isMechanic ? ('mechanic' as const) : ('user' as const),
        senderName: m.type === 'system' ? 'Pocket Wrench' : displayName(sender),
        body: m.text ?? '',
        attachments: m.media
          ? [
              await refToAttachment(m.media, {
                uploaderId: String(m.senderId ?? ''),
                uploaderName: displayName(sender),
                context: 'chat',
                contextId: String(m.conversationId),
                uploadedAt: m.createdAt,
              }),
            ]
          : [],
        flagReasons: m.flagReasons ?? [],
        removedByAdmin: Boolean(m.removedByAdminName),
        removedByAdminName: m.removedByAdminName ?? null,
        removalReason: m.removalReason ?? null,
        createdAt: iso(m.createdAt)!,
        isSystem: m.type === 'system',
      };
    }),
  );
}

conversations.post('/:id/unlock', {
  permission: 'conversations.read',
  params: idParams,
  body: reasonBody,
  handler: async ({ req, params, body }) => {
    const conv = await loadConversation(params.id);
    const messages = await Message.find({ conversationId: conv._id }).sort({ _id: 1 }).limit(2000).lean();
    await recordAudit(req, {
      action: 'conversation.transcript_unlocked',
      targetType: 'conversation',
      targetId: params.id,
      targetLabel: `Conversation ${params.id}`,
      reason: body.reason,
      note: body.note,
    });
    return {
      conversation: (await toConversations([conv]))[0],
      messages: await toMessages(conv, messages),
      audit: await auditFor('conversation', params.id),
      unlockedAt: new Date().toISOString(),
      accessReason: body.reason,
    };
  },
});

conversations.post('/:id/mark-reviewed', {
  permission: 'conversations.moderate',
  params: idParams,
  handler: async ({ req, params }) => {
    const conv = await loadConversation(params.id);
    if (!conv.flags?.length || conv.flagsReviewed)
      throw ApiError.conflict('This conversation has no unreviewed flags.', 'NOTHING_TO_REVIEW');
    await Conversation.updateOne({ _id: conv._id }, { flagsReviewed: true, flagsReviewedAt: new Date() });
    await recordAudit(req, {
      action: 'conversation.flags_reviewed',
      targetType: 'conversation',
      targetId: params.id,
      targetLabel: `Conversation ${params.id}`,
      before: { flagsReviewed: false, flags: conv.flags },
      after: { flagsReviewed: true },
    });
    return (await toConversations([(await Conversation.findById(conv._id).lean())!]))[0];
  },
});

conversations.delete('/:id/messages/:messageId', {
  permission: 'conversations.moderate',
  params: idParams.extend({ messageId: z.string().regex(/^[a-f\d]{24}$/i) }),
  body: reasonBody,
  handler: async ({ req, admin, params, body }) => {
    const conv = await loadConversation(params.id);
    const message = await Message.findOne({ _id: params.messageId, conversationId: conv._id });
    if (!message) throw ApiError.notFound('Message not found.', 'MESSAGE_NOT_FOUND');
    if (message.removedByAdminName || message.removedAt) throw ApiError.conflict('This message has already been removed.', 'MESSAGE_REMOVED');
    message.removedAt = new Date();
    message.removedByAdminName = admin.name;
    message.removalReason = body.reason;
    await message.save();
    if (message.media?.mediaId) await removeMediaFile(String(message.media.mediaId), admin.name, body.reason);
    await recordAudit(req, {
      action: 'conversation.message_removed',
      targetType: 'conversation',
      targetId: params.id,
      targetLabel: (message.text ?? `${message.type} message`).slice(0, 80),
      reason: body.reason,
      note: body.note,
    });
    return { message: (await toMessages(conv, [message.toObject()]))[0], audit: await auditFor('conversation', params.id) };
  },
});

// ─── Media library ──────────────────────────────────────────────

const CONTEXT_PURPOSES: Record<string, string[]> = {
  request: ['request_attachment', 'refund_evidence'],
  chat: ['chat'],
  profile: ['avatar', 'feedback'],
  verification: ['verification_document', 'certification'],
};

/** Deletes the stored file and marks the media record removed. */
async function removeMediaFile(mediaId: string, adminName: string, reason: string) {
  const media = await Media.findById(mediaId);
  if (!media || media.removedAt) return media;
  for (const key of [media.key, media.thumbKey].filter(Boolean) as string[]) {
    await storage.remove(key).catch((err) => logger.warn({ err, key }, 'Could not delete media object'));
  }
  media.removedAt = new Date();
  media.removedByAdminName = adminName;
  media.removalReason = reason;
  await media.save();
  return media;
}

const media = createAdminRouter('/media');

media.get('', {
  permission: 'media.view',
  query: listQuery,
  handler: async ({ query }) => {
    const filter: Record<string, unknown> = { status: 'uploaded' };
    const type = filterValue(query, 'type');
    if (type) filter.kind = type;
    const context = filterValue(query, 'context');
    if (context && CONTEXT_PURPOSES[context]) filter.purpose = { $in: CONTEXT_PURPOSES[context] };
    const status = filterValue(query, 'status');
    if (status === 'removed') filter.removedAt = { $ne: null };
    if (status === 'available') filter.removedAt = null;
    const rx = searchRegex(query.q);
    if (rx) {
      const users = await User.find({ fullName: rx }, { _id: 1 }).limit(200).lean();
      filter.$or = [
        { originalName: rx },
        { ownerId: { $in: users.map((u) => u._id) } },
        ...(Types.ObjectId.isValid(query.q!) ? [{ _id: new Types.ObjectId(query.q!) }, { 'attachedTo.id': new Types.ObjectId(query.q!) }] : []),
      ];
    }
    const [rows, total, agg] = await Promise.all([
      Media.find(filter)
        .sort(mongoSort(query.sort, { uploadedAt: 'createdAt', sizeBytes: 'size', fileName: 'originalName' }))
        .skip(skip(query))
        .limit(query.pageSize)
        .lean(),
      Media.countDocuments(filter),
      Media.aggregate<{ _id: null; files: number; bytes: number; images: number; documents: number; removed: number }>([
        { $match: { status: 'uploaded' } },
        {
          $group: {
            _id: null,
            files: { $sum: { $cond: [{ $ifNull: ['$removedAt', false] }, 0, 1] } },
            bytes: { $sum: { $cond: [{ $ifNull: ['$removedAt', false] }, 0, '$size'] } },
            images: { $sum: { $cond: [{ $and: [{ $eq: ['$kind', 'image'] }, { $not: [{ $ifNull: ['$removedAt', false] }] }] }, 1, 0] } },
            documents: { $sum: { $cond: [{ $and: [{ $eq: ['$kind', 'document'] }, { $not: [{ $ifNull: ['$removedAt', false] }] }] }, 1, 0] } },
            removed: { $sum: { $cond: [{ $ifNull: ['$removedAt', false] }, 1, 0] } },
          },
        },
      ]),
    ]);
    const owners = await loadUsers(rows.map((m) => m.ownerId));
    const s = agg[0];
    return listResponse(
      await Promise.all(rows.map((m) => toAttachment(m, displayName(owners.get(String(m.ownerId)))))),
      total,
      query,
      {
        summary: {
          availableFiles: s?.files ?? 0,
          availableBytes: s?.bytes ?? 0,
          imageCount: s?.images ?? 0,
          documentCount: s?.documents ?? 0,
          removedCount: s?.removed ?? 0,
        },
      },
    );
  },
});

async function mediaSource(m: InstanceType<typeof Media> | Record<string, any>) {
  const ctxId = m.attachedTo?.id ? String(m.attachedTo.id) : String(m.ownerId);
  switch (m.purpose) {
    case 'request_attachment': {
      const r = await SupportRequest.findById(ctxId, { title: 1 }).lean();
      return { context: 'request', id: ctxId, label: r?.title ?? 'Deleted request', exists: Boolean(r) };
    }
    case 'refund_evidence': {
      const c = await RefundCase.findById(ctxId, { caseNo: 1, bookingId: 1 }).lean();
      const b = c ? await Booking.findById(c.bookingId, { requestId: 1 }).lean() : null;
      return { context: 'request', id: b ? String(b.requestId) : ctxId, label: c ? `Refund case ${c.caseNo}` : 'Refund case', exists: Boolean(c) };
    }
    case 'chat': {
      const c = await Conversation.findById(ctxId).lean();
      return { context: 'chat', id: ctxId, label: c ? 'Chat conversation' : 'Deleted conversation', exists: Boolean(c) };
    }
    case 'verification_document':
    case 'certification':
      return { context: 'verification', id: String(m.ownerId), label: 'Verification documents', exists: true };
    default:
      return { context: 'profile', id: String(m.ownerId), label: m.purpose === 'avatar' ? 'Profile photo' : 'Feedback screenshot', exists: true };
  }
}

media.get('/:id', {
  permission: 'media.view',
  params: idParams,
  handler: async ({ params }) => {
    const m = await Media.findById(params.id).lean();
    if (!m) throw ApiError.notFound('File not found.', 'MEDIA_NOT_FOUND');
    const owner = await User.findById(m.ownerId, { fullName: 1, role: 1 }).lean();
    return {
      item: await toAttachment(m, displayName(owner)),
      source: await mediaSource(m),
      uploader: {
        id: String(m.ownerId),
        name: displayName(owner),
        role: owner?.role === 'mechanic' ? 'mechanic' : owner?.role === 'customer' ? 'user' : null,
      },
      notes: await notesFor('media', params.id),
      audit: await auditFor('media', params.id),
    };
  },
});

media.delete('/:id', {
  permission: 'media.remove',
  params: idParams,
  body: reasonBody,
  handler: async ({ req, admin, params, body }) => {
    const m = await Media.findById(params.id);
    if (!m) throw ApiError.notFound('File not found.', 'MEDIA_NOT_FOUND');
    if (m.removedAt) throw ApiError.conflict('This file has already been removed.', 'MEDIA_REMOVED');
    if (m.purpose === 'verification_document' || m.purpose === 'certification')
      throw ApiError.conflict('Reject verification documents from the Verification Center instead.', 'USE_VERIFICATION_CENTER');

    // Detach the file from wherever it is shown.
    const ctxId = m.attachedTo?.id;
    if (m.purpose === 'request_attachment' && ctxId)
      await SupportRequest.updateOne({ _id: ctxId }, { $pull: { attachments: { mediaId: m._id } } });
    if (m.purpose === 'chat')
      await Message.updateMany(
        { 'media.mediaId': m._id, removedAt: null },
        { removedAt: new Date(), removedByAdminName: admin.name, removalReason: body.reason },
      );
    if (m.purpose === 'avatar') {
      const user = await User.findOneAndUpdate({ _id: m.ownerId, avatarKey: m.key }, { $unset: { avatarKey: 1 } });
      if (user?.role === 'mechanic') await refreshMechanicListing(user._id);
    }
    const removed = await removeMediaFile(params.id, admin.name, body.reason);
    await recordAudit(req, {
      action: 'media.removed',
      targetType: 'media',
      targetId: params.id,
      targetLabel: m.originalName ?? m.key.split('/').pop() ?? 'file',
      reason: body.reason,
      note: body.note,
    });
    const owner = await User.findById(m.ownerId, { fullName: 1 }).lean();
    return toAttachment(removed!.toObject(), displayName(owner));
  },
});

export { requests as requestsRouter, conversations as conversationsRouter, media as mediaRouter };
