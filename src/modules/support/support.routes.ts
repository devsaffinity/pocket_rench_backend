import { Types } from 'mongoose';
import { z } from 'zod';
import { createRouter } from '../../core/router';
import { ApiError } from '../../utils/errors';
import { idParams, objectId } from '../../utils/validation';
import { consumeMedia, serializeMediaRef, toMediaRef } from '../media/media.service';
import { nextSequence } from '../system/counter.model';
import { User } from '../users/user.model';
import { SupportTicket, TICKET_CATEGORIES, TicketMessage, type ISupportTicket, type ITicketMessage } from './ticket.model';

/** Help & Support conversations between an app user and the Pocket Wrench team. */
const support = createRouter('/support/tickets', 'Help & Support');

function serializeTicket(t: ISupportTicket) {
  return {
    id: String(t._id),
    ticketNo: t.ticketNo,
    subject: t.subject,
    category: t.category,
    status: t.status,
    lastReplyAt: t.lastReplyAt,
    createdAt: t.createdAt,
  };
}

function serializeMessage(m: ITicketMessage) {
  return {
    id: String(m._id),
    from: m.senderRole === 'requester' ? 'me' : 'support',
    senderName: m.senderRole === 'requester' ? m.senderName : 'Pocket Wrench Support',
    body: m.body,
    attachments: (m.attachments ?? []).map((a) => serializeMediaRef(a as Parameters<typeof serializeMediaRef>[0])),
    createdAt: m.createdAt,
  };
}

async function ownTicket(userId: string, id: string) {
  const ticket = await SupportTicket.findOne({ _id: id, userId });
  if (!ticket) throw ApiError.notFound('Ticket not found');
  return ticket;
}

const messageBody = z.object({
  message: z.string().trim().min(1).max(4000),
  attachmentMediaIds: z.array(objectId).max(3).optional().describe('Upload first with purpose=feedback'),
});

support.post('/', {
  summary: 'Open a support ticket',
  auth: ['customer', 'mechanic'],
  status: 201,
  body: messageBody.extend({
    subject: z.string().trim().min(3).max(150),
    category: z.enum(TICKET_CATEGORIES).default('other'),
  }),
  handler: async ({ user, body }) => {
    const me = await User.findById(user.id, { fullName: 1 }).lean();
    const ticketId = new Types.ObjectId();
    const media = await consumeMedia(user.id, body.attachmentMediaIds ?? [], 'feedback', {
      attachTo: { type: 'support_ticket', id: ticketId },
    });
    const ticket = await SupportTicket.create({
      _id: ticketId,
      ticketNo: `SUP-${String(await nextSequence('support-ticket')).padStart(5, '0')}`,
      userId: user.id,
      requesterType: user.role === 'mechanic' ? 'mechanic' : 'user',
      subject: body.subject,
      category: body.category,
      priority: body.category === 'safety' || body.category === 'payments' ? 'high' : 'normal',
    });
    await TicketMessage.create({
      ticketId,
      senderRole: 'requester',
      senderId: user.id,
      senderName: me?.fullName ?? 'User',
      body: body.message,
      attachments: media.map(toMediaRef),
    });
    return serializeTicket(ticket.toObject());
  },
});

support.get('/', {
  summary: 'My support tickets',
  auth: ['customer', 'mechanic'],
  handler: async ({ user }) => {
    const rows = await SupportTicket.find({ userId: user.id }).sort({ lastReplyAt: -1 }).limit(100).lean();
    return rows.map(serializeTicket);
  },
});

support.get('/:id', {
  summary: 'A support ticket with its messages',
  auth: ['customer', 'mechanic'],
  params: idParams,
  handler: async ({ user, params }) => {
    const ticket = await ownTicket(user.id, params.id);
    const messages = await TicketMessage.find({ ticketId: ticket._id, senderRole: { $ne: 'internal_note' } })
      .sort({ createdAt: 1 })
      .lean();
    return { ...serializeTicket(ticket.toObject()), messages: messages.map(serializeMessage) };
  },
});

support.post('/:id/messages', {
  summary: 'Reply on a support ticket (reopens it if closed)',
  auth: ['customer', 'mechanic'],
  params: idParams,
  status: 201,
  body: messageBody,
  handler: async ({ user, params, body }) => {
    const ticket = await ownTicket(user.id, params.id);
    const me = await User.findById(user.id, { fullName: 1 }).lean();
    const media = await consumeMedia(user.id, body.attachmentMediaIds ?? [], 'feedback', {
      attachTo: { type: 'support_ticket', id: ticket._id },
    });
    const msg = await TicketMessage.create({
      ticketId: ticket._id,
      senderRole: 'requester',
      senderId: user.id,
      senderName: me?.fullName ?? 'User',
      body: body.message,
      attachments: media.map(toMediaRef),
    });
    ticket.status = 'open';
    ticket.lastReplyAt = new Date();
    await ticket.save();
    return serializeMessage(msg.toObject());
  },
});

export default support;
