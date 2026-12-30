import { z } from 'zod';
import { createRouter } from '../../core/router';
import { ApiError } from '../../utils/errors';
import { objectId } from '../../utils/validation';
import { Booking } from '../bookings/booking.model';
import { Conversation, Message } from '../chat/chat.model';
import { MechanicProfile } from '../mechanics/mechanic.model';
import { SupportRequest } from '../requests/request.model';
import { Review } from '../reviews/review.model';
import { User } from '../users/user.model';
import { REPORT_REASON_LABELS, REPORT_REASONS, REPORT_TARGET_TYPES, Report, type ReportTargetType } from './report.model';

/** Finds who owns the reported thing and a short label for the admin queue; checks the reporter can see it. */
async function describeTarget(userId: string, type: ReportTargetType, id: string) {
  switch (type) {
    case 'user':
    case 'mechanic': {
      const u = await User.findById(id).lean();
      if (!u || u.status === 'deleted') return null;
      if (type === 'mechanic' && u.role !== 'mechanic') return null;
      const profile = type === 'mechanic' ? await MechanicProfile.findOne({ userId: id }, { workshopName: 1 }).lean() : null;
      return { ownerId: u._id, label: profile?.workshopName ? `${u.fullName} (${profile.workshopName})` : u.fullName };
    }
    case 'request': {
      const r = await SupportRequest.findById(id).lean();
      if (!r) return null;
      return { ownerId: r.customerId, label: r.title };
    }
    case 'message': {
      const m = await Message.findById(id).lean();
      if (!m?.senderId) return null;
      const conv = await Conversation.findById(m.conversationId).lean();
      if (!conv || ![String(conv.customerId), String(conv.mechanicId)].includes(userId)) return null;
      return { ownerId: m.senderId, label: (m.text ?? `${m.type} message`).slice(0, 80) };
    }
    case 'rating': {
      const rv = await Review.findById(id).lean();
      if (!rv) return null;
      const booking = await Booking.findById(rv.bookingId, { mechanicId: 1, customerId: 1 }).lean();
      return { ownerId: rv.customerId, label: rv.comment?.slice(0, 80) || `Review on booking ${String(booking?._id ?? '')}` };
    }
  }
}

const reports = createRouter('/reports', 'Reports');

reports.get('/reasons', {
  summary: 'Reasons a user can pick when reporting something',
  handler: () => REPORT_REASONS.map((value) => ({ value, label: REPORT_REASON_LABELS[value] })),
});

reports.post('/', {
  summary: 'Report a user, mechanic, request, chat message or review to the Pocket Wrench team',
  auth: true,
  status: 201,
  body: z.object({
    targetType: z.enum(REPORT_TARGET_TYPES),
    targetId: objectId,
    reason: z.enum(REPORT_REASONS),
    details: z.string().trim().max(1000).optional(),
  }),
  handler: async ({ user, body }) => {
    const target = await describeTarget(user.id, body.targetType, body.targetId);
    if (!target) throw ApiError.notFound('We could not find what you are reporting');
    if (String(target.ownerId) === user.id) throw ApiError.badRequest('You cannot report yourself', 'SELF_REPORT');
    const existing = await Report.findOne({
      reporterId: user.id,
      targetType: body.targetType,
      targetId: body.targetId,
      status: 'open',
    }).lean();
    if (existing) return { id: String(existing._id), received: true };
    const report = await Report.create({
      reporterId: user.id,
      targetType: body.targetType,
      targetId: body.targetId,
      targetOwnerId: target.ownerId,
      targetLabel: target.label,
      reason: body.reason,
      details: body.details,
    });
    return { id: String(report._id), received: true };
  },
});

export default reports;
