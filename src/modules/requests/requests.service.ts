import { Types } from 'mongoose';
import type { AuthUser } from '../../core/types';
import { ApiError } from '../../utils/errors';
import { toPage, skipFor } from '../../utils/pagination';
import { Booking } from '../bookings/booking.model';
import { resolveBooking } from '../bookings/bookings.service';
import { assertSlugs, catalogNameMap } from '../catalog/catalog.service';
import { Conversation, Message } from '../chat/chat.model';
import { consumeMedia, serializeMediaRef, toMediaRef } from '../media/media.service';
import { getSettings } from '../system/settings.service';
import { publicUserSummaries } from '../users/users.service';
import { SupportRequest, type ISupportRequest, type Urgency } from './request.model';

export interface RequestInput {
  title: string;
  category: string;
  vehicle: { make: string; model: string; year: number; engine?: string };
  urgency: Urgency;
  description: string;
  attachmentMediaIds?: string[];
}

export async function serializeRequests(requests: ISupportRequest[], opts: { includeCustomer?: boolean } = {}) {
  if (!requests.length) return [];
  const [categories, brands] = await Promise.all([catalogNameMap('specialty'), catalogNameMap('brand')]);
  const bookingIds = requests.map((r) => r.activeBookingId).filter(Boolean) as Types.ObjectId[];
  const bookings = bookingIds.length
    ? await Booking.find({ _id: { $in: bookingIds } }).select('status mechanicId service respondBy conversationId').lean()
    : [];
  const bookingById = new Map(bookings.map((b) => [String(b._id), b]));
  const people = await publicUserSummaries([
    ...bookings.map((b) => b.mechanicId),
    ...(opts.includeCustomer ? requests.map((r) => r.customerId) : []),
  ]);

  return requests.map((r) => {
    const make = brands.get(r.vehicle.make) ?? r.vehicle.make;
    const booking = r.activeBookingId ? bookingById.get(String(r.activeBookingId)) : undefined;
    return {
      id: String(r._id),
      title: r.title,
      category: { slug: r.category, name: categories.get(r.category) ?? r.category },
      vehicle: {
        make: { slug: r.vehicle.make, name: make },
        model: r.vehicle.model,
        year: r.vehicle.year,
        engine: r.vehicle.engine ?? null,
        label: `${r.vehicle.year} ${make} ${r.vehicle.model}`,
      },
      urgency: r.urgency,
      description: r.description,
      attachments: r.attachments.map(serializeMediaRef),
      status: r.status,
      activeBooking: booking
        ? {
            id: String(booking._id),
            status: booking.status,
            service: booking.service.name,
            respondBy: booking.respondBy ?? null,
            conversationId: booking.conversationId ? String(booking.conversationId) : null,
            mechanic: people.get(String(booking.mechanicId)) ?? null,
          }
        : null,
      ...(opts.includeCustomer ? { requester: people.get(String(r.customerId)) ?? null } : {}),
      resolvedAt: r.resolvedAt ?? null,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  });
}

async function serializeOne(r: ISupportRequest, opts?: { includeCustomer?: boolean }) {
  return (await serializeRequests([r], opts))[0]!;
}

async function validateInput(input: Partial<RequestInput>) {
  if (input.category) await assertSlugs('specialty', [input.category], 'category');
  if (input.vehicle?.make) await assertSlugs('brand', [input.vehicle.make], 'vehicle make');
}

/** Admin-configurable cap on photos/videos/documents per request. */
async function assertAttachmentLimit(count: number) {
  const max = (await getSettings()).marketplace.maxAttachmentsPerRequest;
  if (count > max) throw ApiError.unprocessable(`You can attach up to ${max} files to a request`, 'TOO_MANY_ATTACHMENTS');
}

export async function createRequest(customerId: string, input: RequestInput) {
  await validateInput(input);
  await assertAttachmentLimit(input.attachmentMediaIds?.length ?? 0);
  const _id = new Types.ObjectId();
  const media = await consumeMedia(customerId, input.attachmentMediaIds ?? [], 'request_attachment', {
    attachTo: { type: 'request', id: _id },
  });
  const request = await SupportRequest.create({
    _id,
    customerId,
    title: input.title,
    category: input.category,
    vehicle: input.vehicle,
    urgency: input.urgency,
    description: input.description,
    attachments: media.map(toMediaRef),
  });
  return serializeOne(request.toObject());
}

export async function listMyRequests(customerId: string, tab: 'all' | 'active' | 'resolved', page: number, limit: number) {
  const filter: Record<string, unknown> = { customerId, removedAt: null };
  if (tab === 'active') filter.status = { $in: ['open', 'in_progress'] };
  else if (tab === 'resolved') filter.status = 'resolved';
  else filter.status = { $ne: 'cancelled' };
  const [items, total] = await Promise.all([
    SupportRequest.find(filter).sort({ createdAt: -1 }).skip(skipFor(page, limit)).limit(limit).lean(),
    SupportRequest.countDocuments(filter),
  ]);
  return toPage(await serializeRequests(items), total, page, limit);
}

/** Owner, or a mechanic who has (had) a paid booking for this request. */
export async function getRequestForViewer(viewer: AuthUser, requestId: string) {
  const request = await SupportRequest.findById(requestId).lean();
  if (!request || request.removedAt) throw ApiError.notFound('Request not found');
  if (String(request.customerId) === viewer.id) return serializeOne(request);
  if (viewer.role === 'mechanic') {
    const booking = await Booking.exists({
      requestId,
      mechanicId: viewer.id,
      status: { $ne: 'pending_payment' },
    });
    if (booking) return serializeOne(request, { includeCustomer: true });
  }
  throw ApiError.notFound('Request not found');
}

async function ownedRequest(customerId: string, requestId: string) {
  const request = await SupportRequest.findOne({ _id: requestId, customerId, removedAt: null });
  if (!request) throw ApiError.notFound('Request not found');
  return request;
}

export async function updateRequest(customerId: string, requestId: string, input: Partial<RequestInput>) {
  const request = await ownedRequest(customerId, requestId);
  if (request.status === 'resolved' || request.status === 'cancelled')
    throw ApiError.conflict('Closed requests cannot be edited', 'REQUEST_CLOSED');
  await validateInput(input);
  if (input.title !== undefined) request.title = input.title;
  if (input.category !== undefined) request.category = input.category;
  if (input.vehicle !== undefined) request.vehicle = input.vehicle;
  if (input.urgency !== undefined) request.urgency = input.urgency;
  if (input.description !== undefined) request.description = input.description;
  if (input.attachmentMediaIds !== undefined) {
    await assertAttachmentLimit(input.attachmentMediaIds.length);
    const keep = request.attachments.filter((a) => input.attachmentMediaIds!.includes(String(a.mediaId)));
    const keptIds = new Set(keep.map((a) => String(a.mediaId)));
    const added = await consumeMedia(
      customerId,
      input.attachmentMediaIds.filter((id) => !keptIds.has(id)),
      'request_attachment',
      { attachTo: { type: 'request', id: request._id } },
    );
    request.attachments = [...keep, ...added.map(toMediaRef)];
  }
  await request.save();
  return serializeOne(request.toObject());
}

export async function cancelRequest(customerId: string, requestId: string) {
  const request = await ownedRequest(customerId, requestId);
  if (request.status === 'in_progress')
    throw ApiError.conflict('A mechanic is working on this request. Cancel the booking first.', 'REQUEST_IN_PROGRESS');
  if (request.status === 'resolved') throw ApiError.conflict('Resolved requests cannot be cancelled', 'REQUEST_CLOSED');
  request.status = 'cancelled';
  request.cancelledAt = new Date();
  await request.save();
  return { cancelled: true };
}

/** "Mark as resolved". Also resolves the active booking, which starts the mechanic's payout clock. */
export async function resolveRequest(customerId: string, requestId: string) {
  const request = await ownedRequest(customerId, requestId);
  if (request.status === 'resolved') return serializeOne(request.toObject());
  if (request.status === 'cancelled') throw ApiError.conflict('This request was cancelled', 'REQUEST_CLOSED');
  if (request.activeBookingId) {
    const booking = await Booking.findById(request.activeBookingId).lean();
    if (booking?.status === 'awaiting_mechanic')
      throw ApiError.conflict('The mechanic has not accepted yet. Cancel the booking instead.', 'BOOKING_NOT_ACCEPTED');
    if (booking?.status === 'active') {
      await resolveBooking({ id: customerId, role: 'customer' }, String(booking._id));
      return serializeOne((await SupportRequest.findById(requestId).lean())!);
    }
  }
  request.status = 'resolved';
  request.resolvedAt = new Date();
  await request.save();
  return serializeOne(request.toObject());
}

/** Gallery: request attachments + files shared in this viewer's conversations about it. */
export async function listRequestMedia(viewer: AuthUser, requestId: string) {
  await getRequestForViewer(viewer, requestId);
  const request = (await SupportRequest.findById(requestId).lean())!;
  const participantFilter =
    viewer.role === 'mechanic' ? { mechanicId: viewer.id } : { customerId: viewer.id };
  const convs = await Conversation.find({ requestId, ...participantFilter }).select('_id').lean();
  const messages = await Message.find({
    conversationId: { $in: convs.map((c) => c._id) },
    media: { $exists: true },
    removedAt: null,
  })
    .sort({ _id: -1 })
    .limit(500)
    .lean();
  return [
    ...request.attachments.map((a) => ({ ...serializeMediaRef(a), source: 'request' as const, createdAt: request.createdAt })),
    ...messages.map((m) => ({ ...serializeMediaRef(m.media!), source: 'chat' as const, createdAt: m.createdAt })),
  ];
}
