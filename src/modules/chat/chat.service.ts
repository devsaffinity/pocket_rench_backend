import { Types } from 'mongoose';
import type { Role } from '../../core/types';
import { emitToUser } from '../../realtime/emitter';
import { ApiError } from '../../utils/errors';
import { escapeRegex } from '../../utils/validation';
import { Booking, type BookingStatus } from '../bookings/booking.model';
import { catalogNameMap } from '../catalog/catalog.service';
import { consumeMedia, serializeMediaRef, toMediaRef } from '../media/media.service';
import { notify } from '../notifications/notifications.service';
import { SupportRequest } from '../requests/request.model';
import { publicUserSummaries } from '../users/users.service';
import { Conversation, Message, type IConversation, type IMessage, type MessageType } from './chat.model';
import { scanText } from './safety';

type Id = string | Types.ObjectId;

const CHAT_OPEN_STATUSES: BookingStatus[] = ['awaiting_mechanic', 'active', 'resolved'];

export function serializeMessage(m: IMessage) {
  return {
    id: String(m._id),
    conversationId: String(m.conversationId),
    senderId: m.senderId ? String(m.senderId) : null,
    type: m.type,
    text: m.removedAt ? null : (m.text ?? null),
    media: m.media && !m.removedAt ? serializeMediaRef(m.media) : null,
    event: m.event ?? null,
    clientId: m.clientId ?? null,
    removed: Boolean(m.removedAt),
    readAt: m.readAt ?? null,
    createdAt: m.createdAt,
  };
}

function preview(type: MessageType, text?: string) {
  if (type === 'text' || type === 'system') return (text ?? '').slice(0, 140);
  return { image: '📷 Photo', video: '🎥 Video', audio: '🎤 Voice note', document: '📄 Document' }[type];
}

async function loadForParticipant(userId: string, conversationId: string) {
  const conv = await Conversation.findById(conversationId);
  if (!conv) throw ApiError.notFound('Conversation not found');
  const isCustomer = String(conv.customerId) === userId;
  const isMechanic = String(conv.mechanicId) === userId;
  if (!isCustomer && !isMechanic) throw ApiError.notFound('Conversation not found');
  return { conv, isCustomer, otherId: isCustomer ? conv.mechanicId : conv.customerId };
}

/** Called when a booking is paid: opens (or re-opens) the thread for this customer/mechanic/request. */
export async function openConversation(input: { customerId: Id; mechanicId: Id; requestId: Id; bookingId: Id }) {
  const conv = await Conversation.findOneAndUpdate(
    { customerId: input.customerId, mechanicId: input.mechanicId, requestId: input.requestId },
    { $set: { bookingId: input.bookingId }, $setOnInsert: { lastMessageAt: new Date() } },
    { upsert: true, returnDocument: 'after' },
  );
  return conv!;
}

/** Adds a system line ("King Tom accepted your request") visible to both sides. */
export async function postSystemMessage(conversationId: Id, event: string, text: string) {
  const message = await Message.create({ conversationId, type: 'system', event, text });
  const conv = await Conversation.findByIdAndUpdate(
    conversationId,
    { lastMessage: { text, type: 'system', createdAt: message.createdAt }, lastMessageAt: message.createdAt },
    { returnDocument: 'after' },
  ).lean();
  if (conv) {
    const payload = serializeMessage(message.toObject());
    emitToUser(conv.customerId, 'message:new', payload);
    emitToUser(conv.mechanicId, 'message:new', payload);
  }
}

export async function sendMessage(
  userId: string,
  conversationId: string,
  input: { type: Exclude<MessageType, 'system'>; text?: string; mediaId?: string; clientId?: string },
) {
  const { conv, isCustomer, otherId } = await loadForParticipant(userId, conversationId);
  const booking = await Booking.findById(conv.bookingId).select('status').lean();
  if (!booking || !CHAT_OPEN_STATUSES.includes(booking.status))
    throw ApiError.conflict('This conversation is closed', 'CONVERSATION_CLOSED');

  if (input.clientId) {
    const existing = await Message.findOne({ conversationId, senderId: userId, clientId: input.clientId }).lean();
    if (existing) return serializeMessage(existing);
  }

  let media: IMessage['media'];
  if (input.type === 'text') {
    if (!input.text?.trim()) throw ApiError.unprocessable('Message text is required');
  } else {
    if (!input.mediaId) throw ApiError.unprocessable('mediaId is required for attachments');
    const [m] = await consumeMedia(userId, [input.mediaId], 'chat', {
      kinds: [input.type === 'audio' ? 'audio' : input.type],
      attachTo: { type: 'conversation', id: conv._id },
    });
    media = toMediaRef(m!);
  }

  const flagReasons = scanText(input.text);
  const message = await Message.create({
    conversationId: conv._id,
    senderId: userId,
    type: input.type,
    text: input.text?.trim() || undefined,
    media,
    clientId: input.clientId,
    flagReasons,
  });

  const text = preview(input.type, input.text);
  await Conversation.updateOne(
    { _id: conv._id },
    {
      lastMessage: { text, type: input.type, senderId: new Types.ObjectId(userId), createdAt: message.createdAt },
      lastMessageAt: message.createdAt,
      $inc: { [isCustomer ? 'unreadMechanic' : 'unreadCustomer']: 1 },
      ...(flagReasons.length ? { $addToSet: { flags: { $each: flagReasons } }, flagsReviewed: false } : {}),
    },
  );

  const payload = serializeMessage(message.toObject());
  emitToUser(userId, 'message:new', payload);
  emitToUser(otherId, 'message:new', payload);

  const sender = (await publicUserSummaries([userId])).get(userId);
  await notify(otherId, 'new_message', {
    title: sender?.fullName ?? 'New message',
    body: text,
    data: { conversationId: conv._id, messageId: message._id },
  });
  return payload;
}

export async function markConversationRead(userId: string, conversationId: string) {
  const { conv, isCustomer, otherId } = await loadForParticipant(userId, conversationId);
  const now = new Date();
  await Promise.all([
    Conversation.updateOne({ _id: conv._id }, { [isCustomer ? 'unreadCustomer' : 'unreadMechanic']: 0 }),
    Message.updateMany({ conversationId: conv._id, senderId: otherId, readAt: null }, { readAt: now }),
  ]);
  emitToUser(otherId, 'conversation:read', { conversationId, readerId: userId, readAt: now });
  return { read: true };
}

async function serializeConversations(userId: string, convs: IConversation[]) {
  if (!convs.length) return [];
  const otherIds = convs.map((c) => (String(c.customerId) === userId ? c.mechanicId : c.customerId));
  const [people, requests, bookings, categories] = await Promise.all([
    publicUserSummaries(otherIds),
    SupportRequest.find({ _id: { $in: convs.map((c) => c.requestId) } })
      .select('title vehicle category status')
      .lean(),
    Booking.find({ _id: { $in: convs.map((c) => c.bookingId) } })
      .select('status service')
      .lean(),
    catalogNameMap('specialty'),
  ]);
  const requestById = new Map(requests.map((r) => [String(r._id), r]));
  const bookingById = new Map(bookings.map((b) => [String(b._id), b]));

  return convs.map((c, i) => {
    const isCustomer = String(c.customerId) === userId;
    const request = requestById.get(String(c.requestId));
    const booking = bookingById.get(String(c.bookingId));
    return {
      id: String(c._id),
      otherUser: people.get(String(otherIds[i])) ?? null,
      request: request
        ? {
            id: String(request._id),
            title: request.title,
            vehicle: `${request.vehicle.year} ${request.vehicle.make} ${request.vehicle.model}`,
            category: categories.get(request.category) ?? request.category,
            status: request.status,
          }
        : null,
      booking: booking ? { id: String(booking._id), status: booking.status, service: booking.service.name } : null,
      canSend: Boolean(booking && CHAT_OPEN_STATUSES.includes(booking.status)),
      lastMessage: c.lastMessage?.createdAt
        ? {
            text: c.lastMessage.text,
            type: c.lastMessage.type,
            fromMe: c.lastMessage.senderId ? String(c.lastMessage.senderId) === userId : false,
            createdAt: c.lastMessage.createdAt,
          }
        : null,
      unreadCount: isCustomer ? c.unreadCustomer : c.unreadMechanic,
      updatedAt: c.lastMessageAt,
    };
  });
}

export async function listConversations(
  user: { id: string; role: Role },
  opts: { q?: string; page: number; limit: number },
) {
  const mine = user.role === 'mechanic' ? { mechanicId: new Types.ObjectId(user.id) } : { customerId: new Types.ObjectId(user.id) };
  const otherField = user.role === 'mechanic' ? '$customerId' : '$mechanicId';

  const pipeline: Parameters<typeof Conversation.aggregate>[0] = [{ $match: mine }];
  if (opts.q?.trim()) {
    pipeline.push(
      { $lookup: { from: 'users', let: { other: otherField }, pipeline: [{ $match: { $expr: { $eq: ['$_id', '$$other'] } } }, { $project: { fullName: 1 } }], as: 'other' } },
      { $lookup: { from: 'supportrequests', localField: 'requestId', foreignField: '_id', pipeline: [{ $project: { title: 1 } }], as: 'req' } },
      {
        $match: {
          $or: [
            { 'other.fullName': { $regex: escapeRegex(opts.q.trim()), $options: 'i' } },
            { 'req.title': { $regex: escapeRegex(opts.q.trim()), $options: 'i' } },
          ],
        },
      },
      { $project: { other: 0, req: 0 } },
    );
  }
  pipeline.push(
    { $sort: { lastMessageAt: -1 } },
    { $facet: { items: [{ $skip: (opts.page - 1) * opts.limit }, { $limit: opts.limit }], total: [{ $count: 'n' }] } },
  );
  const [res] = await Conversation.aggregate<{ items: IConversation[]; total: { n: number }[] }>(pipeline);
  const total = res?.total[0]?.n ?? 0;
  return {
    items: await serializeConversations(user.id, res?.items ?? []),
    page: opts.page,
    limit: opts.limit,
    total,
    hasMore: opts.page * opts.limit < total,
  };
}

export async function getConversation(userId: string, conversationId: string) {
  const { conv } = await loadForParticipant(userId, conversationId);
  const [item] = await serializeConversations(userId, [conv.toObject()]);
  return item;
}

export async function unreadConversationsCount(user: { id: string; role: Role }) {
  const filter =
    user.role === 'mechanic' ? { mechanicId: user.id, unreadMechanic: { $gt: 0 } } : { customerId: user.id, unreadCustomer: { $gt: 0 } };
  return Conversation.countDocuments(filter);
}

/** Newest first. Pass `before` (a message id) to load older pages. */
export async function listMessages(userId: string, conversationId: string, opts: { before?: string; limit: number }) {
  const { conv } = await loadForParticipant(userId, conversationId);
  const filter: Record<string, unknown> = { conversationId: conv._id };
  if (opts.before) filter._id = { $lt: new Types.ObjectId(opts.before) };
  const messages = await Message.find(filter).sort({ _id: -1 }).limit(opts.limit + 1).lean();
  const hasMore = messages.length > opts.limit;
  const items = messages.slice(0, opts.limit).map(serializeMessage);
  return { items, hasMore, nextBefore: hasMore ? items[items.length - 1]!.id : null };
}

/** In-app gallery: every photo / video / document shared in the thread. */
export async function listConversationMedia(userId: string, conversationId: string) {
  const { conv } = await loadForParticipant(userId, conversationId);
  const messages = await Message.find({ conversationId: conv._id, media: { $exists: true }, removedAt: null })
    .sort({ _id: -1 })
    .limit(500)
    .lean();
  return messages.map((m) => ({
    ...serializeMediaRef(m.media!),
    messageId: String(m._id),
    senderId: m.senderId ? String(m.senderId) : null,
    createdAt: m.createdAt,
  }));
}

export async function assertParticipant(userId: string, conversationId: string) {
  return loadForParticipant(userId, conversationId);
}
