import { Types } from 'mongoose';
import { z } from 'zod';
import { enqueue } from '../../jobs/queue';
import { ApiError } from '../../utils/errors';
import { idParams } from '../../utils/validation';
import { Booking } from '../bookings/booking.model';
import { adminCancelBooking } from '../bookings/bookings.service';
import { NOTIFICATION_TYPES } from '../notifications/notification.model';
import {
  BROADCAST_AUDIENCES,
  Broadcast,
  NotificationDelivery,
  NotificationTemplate,
  type BroadcastAudience,
} from '../notifications/broadcast.model';
import { clearTemplateCache, notify } from '../notifications/notifications.service';
import { Notification } from '../notifications/notification.model';
import { Payment } from '../payments/payment.model';
import { issueRefund } from '../payments/payments.service';
import { LedgerEntry } from '../payouts/ledger.model';
import { applyRefundToEarning } from '../payouts/ledger.service';
import { Payout } from '../payouts/payout.model';
import { SupportTicket, TicketMessage, type ISupportTicket } from '../support/ticket.model';
import { Feedback } from '../system/system.routes';
import { User } from '../users/user.model';
import { AdminUser } from './core/admin.models';
import { createAdminRouter } from './core/admin-router';
import { auditFor, notesFor, recordAudit } from './core/audit';
import { dateRange, filterValue, iso, listQuery, listResponse, mongoSort, searchRegex, skip } from './core/list';
import { displayName, fileUrl, loadUsers, toTransactions } from './core/mappers';
import { serializeBroadcast } from './shell.routes';

const reasonBody = z.object({ reason: z.string().trim().min(1, 'Choose a reason.').max(300), note: z.string().trim().max(1000).optional() });

async function usersMatching(q?: string) {
  const rx = searchRegex(q);
  if (!rx) return null;
  return (await User.find({ fullName: rx }, { _id: 1 }).limit(300).lean()).map((u) => u._id);
}

// ─── Transactions (customer payments) ──────────────────────────

const transactions = createAdminRouter('/transactions');

const TX_STATUS_FILTER: Record<string, Record<string, unknown>> = {
  captured: { status: 'paid', chargebackStatus: null },
  authorized: { status: { $in: ['processing', 'requires_payment'] } },
  refunded: { status: 'refunded' },
  partially_refunded: { status: 'partially_refunded' },
  failed: { status: { $in: ['failed', 'cancelled'] } },
  disputed: { chargebackStatus: { $nin: [null, 'won', 'warning_closed'] } },
};

transactions.get('', {
  permission: 'payments.view',
  query: listQuery,
  handler: async ({ query }) => {
    const filter: Record<string, unknown> = { status: { $ne: 'requires_payment' }, ...dateRange(query) };
    const status = filterValue(query, 'status');
    if (status && TX_STATUS_FILTER[status]) Object.assign(filter, TX_STATUS_FILTER[status]);
    const ids = await usersMatching(query.q);
    if (ids) {
      filter.$or = [
        { customerId: { $in: ids } },
        { mechanicId: { $in: ids } },
        { providerPaymentIntentId: searchRegex(query.q) },
        { receiptNo: searchRegex(query.q) },
      ];
    }
    const [rows, total, agg] = await Promise.all([
      Payment.find(filter)
        .sort(mongoSort(query.sort, { createdAt: 'createdAt', amountCents: 'amountCents' }))
        .skip(skip(query))
        .limit(query.pageSize)
        .lean(),
      Payment.countDocuments(filter),
      Payment.aggregate<{ _id: null; volume: number; succeeded: number; refunded: number }>([
        { $match: { status: { $in: ['paid', 'refunded', 'partially_refunded'] } } },
        {
          $group: {
            _id: null,
            volume: { $sum: { $subtract: ['$amountCents', '$refundedCents'] } },
            succeeded: { $sum: 1 },
            refunded: { $sum: { $cond: [{ $gt: ['$refundedCents', 0] }, 1, 0] } },
          },
        },
      ]),
    ]);
    // Platform revenue = customer service fee + mechanic commission on bookings that were not refunded.
    const [fees] = await Booking.aggregate<{ fees: number }>([
      { $match: { status: { $in: ['awaiting_mechanic', 'active', 'resolved'] }, refundStatus: { $ne: 'full' } } },
      { $group: { _id: null, fees: { $sum: { $add: ['$pricing.serviceFeeCents', '$pricing.commissionCents'] } } } },
    ]);
    return listResponse(await toTransactions(rows), total, query, {
      summary: {
        totalVolumeCents: agg[0]?.volume ?? 0,
        platformFeesCents: fees?.fees ?? 0,
        succeededCount: agg[0]?.succeeded ?? 0,
        refundedCount: agg[0]?.refunded ?? 0,
      },
    });
  },
});

transactions.post('/:id/refund', {
  permission: 'payments.refund',
  params: idParams,
  body: reasonBody.extend({ amountCents: z.number().int().min(1).optional() }),
  handler: async ({ req, params, body }) => {
    const payment = await Payment.findById(params.id);
    if (!payment) throw ApiError.notFound('Transaction not found.', 'TRANSACTION_NOT_FOUND');
    const remaining = payment.amountCents - payment.refundedCents;
    if (remaining <= 0 || !['paid', 'partially_refunded'].includes(payment.status))
      throw ApiError.conflict('This payment has nothing left to refund.', 'NOT_REFUNDABLE');
    const amount = Math.min(body.amountCents ?? remaining, remaining);
    const booking = await Booking.findById(payment.bookingId).lean();
    const before = { status: payment.status, refundedCents: payment.refundedCents };

    if (booking && ['awaiting_mechanic', 'active'].includes(booking.status) && amount === remaining) {
      // Booking still open: cancel it, which refunds in full and tells both sides.
      await adminCancelBooking(String(booking._id), body.reason);
    } else {
      const { refundedCents } = await issueRefund({ paymentId: payment._id, amountCents: amount, reason: 'admin_refund' });
      if (booking) await applyRefundToEarning((await Booking.findById(booking._id).lean())!, refundedCents);
      await notify(payment.customerId, 'refund_update', {
        title: 'Refund issued',
        body: `$${(refundedCents / 100).toFixed(2)} is on its way back to you. It can take 5–10 business days to show on your statement.`,
        data: { paymentId: payment._id },
      });
    }
    const after = (await Payment.findById(params.id).lean())!;
    await recordAudit(req, {
      action: 'transaction.refunded',
      targetType: 'transaction',
      targetId: params.id,
      targetLabel: after.receiptNo ?? after.providerPaymentIntentId,
      reason: body.reason,
      note: body.note,
      before,
      after: { status: after.status, refundedCents: after.refundedCents },
    });
    return (await toTransactions([after]))[0];
  },
});

// ─── Payouts (Stripe Connect payouts to mechanics' banks) ──────

const payouts = createAdminRouter('/payouts');

const PAYOUT_STATUS: Record<string, string> = { pending: 'scheduled', in_transit: 'in_transit', paid: 'paid', failed: 'failed', canceled: 'failed' };
const PAYOUT_FILTER: Record<string, Record<string, unknown>> = {
  scheduled: { status: 'pending' },
  in_transit: { status: 'in_transit' },
  paid: { status: 'paid' },
  failed: { status: { $in: ['failed', 'canceled'] } },
};

payouts.get('', {
  permission: 'payouts.view',
  query: listQuery,
  handler: async ({ query }) => {
    const filter: Record<string, unknown> = { ...dateRange(query) };
    const status = filterValue(query, 'status');
    if (status && PAYOUT_FILTER[status]) Object.assign(filter, PAYOUT_FILTER[status]);
    const ids = await usersMatching(query.q);
    if (ids) filter.mechanicId = { $in: ids };
    const [rows, total, agg] = await Promise.all([
      Payout.find(filter).sort(mongoSort(query.sort, { createdAt: 'createdAt', amountCents: 'amountCents' })).skip(skip(query)).limit(query.pageSize).lean(),
      Payout.countDocuments(filter),
      Payout.aggregate<{ _id: string; n: number; cents: number }>([{ $group: { _id: '$status', n: { $sum: 1 }, cents: { $sum: '$amountCents' } } }]),
    ]);
    const users = await loadUsers(rows.map((p) => p.mechanicId));
    const by = new Map(agg.map((a) => [a._id, a]));
    return listResponse(
      rows.map((p) => ({
        id: String(p._id),
        mechanicId: String(p.mechanicId),
        mechanicName: displayName(users.get(String(p.mechanicId))),
        amountCents: p.amountCents,
        currency: 'USD' as const,
        status: PAYOUT_STATUS[p.status] ?? p.status,
        failureReason: p.failureMessage ?? p.failureCode ?? null,
        arrivalDate: iso(p.arrivalDate),
        destination: p.destination ? [p.destination.bankName, p.destination.last4 && `•••• ${p.destination.last4}`].filter(Boolean).join(' ') : null,
        stripeReference: p.providerPayoutId,
        createdAt: iso(p.createdAt)!,
      })),
      total,
      query,
      {
        summary: {
          totalPaidCents: by.get('paid')?.cents ?? 0,
          pendingPayoutsCount: (by.get('pending')?.n ?? 0) + (by.get('in_transit')?.n ?? 0),
          completedCount: by.get('paid')?.n ?? 0,
          failedCount: (by.get('failed')?.n ?? 0) + (by.get('canceled')?.n ?? 0),
        },
      },
    );
  },
});

payouts.post('/:id/retry', {
  permission: 'payouts.manage',
  params: idParams,
  handler: () => {
    throw ApiError.conflict(
      'Stripe retries a failed payout by itself once the mechanic fixes their bank details in the app.',
      'NOT_SUPPORTED',
    );
  },
});

/** Mechanic earnings ledger: what each booking earned and where the money is now. */
const earnings = createAdminRouter('/earnings');

earnings.get('', {
  permission: 'payouts.view',
  query: listQuery,
  handler: async ({ query }) => {
    const filter: Record<string, unknown> = { ...dateRange(query) };
    const status = filterValue(query, 'status');
    if (status) filter.status = status;
    const mechanicId = filterValue(query, 'mechanicId');
    if (mechanicId && Types.ObjectId.isValid(mechanicId)) filter.mechanicId = new Types.ObjectId(mechanicId);
    const ids = await usersMatching(query.q);
    if (ids) filter.mechanicId = { $in: ids };
    const [rows, total, agg] = await Promise.all([
      LedgerEntry.find(filter).sort(mongoSort(query.sort, { createdAt: 'createdAt', amountCents: 'amountCents', releaseAt: 'releaseAt' })).skip(skip(query)).limit(query.pageSize).lean(),
      LedgerEntry.countDocuments(filter),
      LedgerEntry.aggregate<{ _id: string; cents: number; n: number }>([{ $group: { _id: '$status', cents: { $sum: '$amountCents' }, n: { $sum: 1 } } }]),
    ]);
    const users = await loadUsers(rows.map((e) => e.mechanicId));
    const by = new Map(agg.map((a) => [a._id, a]));
    return listResponse(
      rows.map((e) => ({
        id: String(e._id),
        mechanicId: String(e.mechanicId),
        mechanicName: displayName(users.get(String(e.mechanicId))),
        bookingId: String(e.bookingId),
        description: e.description,
        amountCents: e.amountCents,
        originalAmountCents: e.originalAmountCents,
        reversedCents: e.reversedCents,
        status: e.status,
        releaseAt: iso(e.releaseAt),
        transferredAt: iso(e.transferredAt),
        createdAt: iso(e.createdAt)!,
      })),
      total,
      query,
      {
        summary: {
          pendingCents: by.get('pending')?.cents ?? 0,
          onHoldCents: by.get('on_hold')?.cents ?? 0,
          availableCents: by.get('available')?.cents ?? 0,
          transferredCents: by.get('transferred')?.cents ?? 0,
        },
      },
    );
  },
});

// ─── Deferred features (premium plans, live video) ─────────────

const deferred = createAdminRouter();
deferred.get('/plans', { permission: ['plans.manage', 'payments.view'], handler: () => ({ plans: [], subscriptions: [] }) });
deferred.patch('/plans/:id', {
  permission: 'plans.manage',
  handler: () => {
    throw ApiError.conflict('Premium plans are not part of this release yet.', 'FEATURE_NOT_AVAILABLE');
  },
});
deferred.get('/live-sessions', {
  permission: 'live_sessions.view',
  query: listQuery,
  handler: ({ query }) => listResponse([], 0, query, { summary: { totalSessions: 0, liveNow: 0, completed: 0, recordingsAvailable: 0 } }),
});
deferred.get('/live-sessions/:id', {
  permission: 'live_sessions.view',
  handler: () => {
    throw ApiError.notFound('Live video session not found.', 'SESSION_NOT_FOUND');
  },
});

// ─── Help & support tickets ─────────────────────────────────────

const tickets = createAdminRouter('/support-tickets');

async function toTickets(rows: ISupportTicket[]) {
  const users = await loadUsers(rows.map((t) => t.userId));
  return rows.map((t) => ({
    id: String(t._id),
    ticketNo: t.ticketNo,
    subject: t.subject,
    requesterId: String(t.userId),
    requesterName: displayName(users.get(String(t.userId))),
    requesterType: t.requesterType,
    category: t.category,
    status: t.status,
    priority: t.priority,
    assignedAdminId: t.assignedAdminId ? String(t.assignedAdminId) : null,
    assignedAdminName: t.assignedAdminName ?? null,
    lastReplyAt: iso(t.lastReplyAt)!,
    createdAt: iso(t.createdAt)!,
  }));
}

tickets.get('', {
  permission: 'support.view',
  query: listQuery,
  handler: async ({ req, query }) => {
    const filter: Record<string, unknown> = {};
    for (const key of ['status', 'priority', 'requesterType'] as const) {
      const v = filterValue(query, key);
      if (v) filter[key] = v;
    }
    const preset = filterValue(query, 'preset');
    if (preset === 'open') filter.status = 'open';
    if (preset === 'urgent') filter.priority = 'high';
    if (preset === 'resolved') filter.status = 'closed';
    if (preset === 'my_assigned') filter.assignedAdminId = new Types.ObjectId(req.admin!.id);
    const ids = await usersMatching(query.q);
    if (ids) filter.$or = [{ subject: searchRegex(query.q) }, { ticketNo: searchRegex(query.q) }, { userId: { $in: ids } }];
    const [rows, total, agg] = await Promise.all([
      SupportTicket.find(filter).sort(mongoSort(query.sort, { lastReplyAt: 'lastReplyAt', createdAt: 'createdAt', priority: 'priority' }, { lastReplyAt: -1 })).skip(skip(query)).limit(query.pageSize).lean(),
      SupportTicket.countDocuments(filter),
      SupportTicket.aggregate<{ _id: null; total: number; open: number; pending: number; high: number }>([
        {
          $group: {
            _id: null,
            total: { $sum: 1 },
            open: { $sum: { $cond: [{ $eq: ['$status', 'open'] }, 1, 0] } },
            pending: { $sum: { $cond: [{ $eq: ['$status', 'pending'] }, 1, 0] } },
            high: { $sum: { $cond: [{ $and: [{ $eq: ['$priority', 'high'] }, { $ne: ['$status', 'closed'] }] }, 1, 0] } },
          },
        },
      ]),
    ]);
    const s = agg[0];
    return listResponse(await toTickets(rows), total, query, {
      summary: { totalTickets: s?.total ?? 0, openTickets: s?.open ?? 0, pendingUserTickets: s?.pending ?? 0, highPriorityTickets: s?.high ?? 0 },
    });
  },
});

async function ticketDetail(id: string) {
  const t = await SupportTicket.findById(id).lean();
  if (!t) throw ApiError.notFound('Support ticket not found.', 'TICKET_NOT_FOUND');
  const messages = await TicketMessage.find({ ticketId: t._id }).sort({ createdAt: 1 }).lean();
  return {
    ticket: (await toTickets([t]))[0],
    messages: await Promise.all(
      messages.map(async (m) => ({
        id: String(m._id),
        ticketId: String(m.ticketId),
        senderId: String(m.senderId),
        senderName: m.senderName,
        senderRole: m.senderRole,
        body: m.body,
        attachments: await Promise.all((m.attachments ?? []).map(async (a) => ({ name: a.name ?? 'file', url: await fileUrl(a.key), mimeType: a.mimeType }))),
        createdAt: iso(m.createdAt)!,
      })),
    ),
    notes: await notesFor('ticket', id),
    audit: await auditFor('ticket', id),
  };
}

tickets.get('/:id', { permission: 'support.view', params: idParams, handler: ({ params }) => ticketDetail(params.id) });

tickets.post('/:id/reply', {
  permission: 'support.reply',
  params: idParams,
  status: 201,
  body: z.object({
    body: z.string().trim().min(1).max(4000),
    isInternalNote: z.boolean().optional(),
    nextStatus: z.enum(['open', 'pending', 'closed']).optional(),
  }),
  handler: async ({ req, admin, params, body }) => {
    const t = await SupportTicket.findById(params.id);
    if (!t) throw ApiError.notFound('Support ticket not found.', 'TICKET_NOT_FOUND');
    const isNote = Boolean(body.isInternalNote);
    const msg = await TicketMessage.create({
      ticketId: t._id,
      senderRole: isNote ? 'internal_note' : 'admin',
      senderId: admin.id,
      senderName: admin.name,
      body: body.body,
    });
    if (!isNote) {
      t.lastReplyAt = new Date();
      t.status = body.nextStatus ?? 'pending';
      if (!t.assignedAdminId) {
        t.assignedAdminId = new Types.ObjectId(admin.id);
        t.assignedAdminName = admin.name;
      }
      await notify(t.userId, 'system', {
        title: `Support replied: ${t.subject}`,
        body: body.body.slice(0, 180),
        data: { ticketId: t._id },
      });
    } else if (body.nextStatus) t.status = body.nextStatus;
    await t.save();
    await recordAudit(req, {
      action: isNote ? 'ticket.internal_note' : 'ticket.agent_reply',
      targetType: 'ticket',
      targetId: params.id,
      targetLabel: t.subject,
      after: { status: t.status },
    });
    return {
      id: String(msg._id),
      ticketId: params.id,
      senderId: admin.id,
      senderName: admin.name,
      senderRole: msg.senderRole,
      body: msg.body,
      createdAt: iso(msg.createdAt)!,
    };
  },
});

tickets.patch('/:id/status', {
  permission: 'support.reply',
  params: idParams,
  body: z.object({
    status: z.enum(['open', 'pending', 'closed']).optional(),
    priority: z.enum(['low', 'normal', 'high']).optional(),
    assignedAdminId: z.string().regex(/^[a-f\d]{24}$/i).nullable().optional(),
  }),
  handler: async ({ req, params, body }) => {
    const t = await SupportTicket.findById(params.id);
    if (!t) throw ApiError.notFound('Support ticket not found.', 'TICKET_NOT_FOUND');
    const before = { status: t.status, priority: t.priority, assignedAdminName: t.assignedAdminName ?? null };
    if (body.status) t.status = body.status;
    if (body.priority) t.priority = body.priority;
    if (body.assignedAdminId !== undefined) {
      const staff = body.assignedAdminId ? await AdminUser.findById(body.assignedAdminId, { name: 1 }).lean() : null;
      if (body.assignedAdminId && !staff) throw ApiError.badRequest('Choose an admin who exists.', 'INVALID_ASSIGNEE');
      t.assignedAdminId = staff ? staff._id : null;
      t.assignedAdminName = staff?.name ?? null;
    }
    await t.save();
    await recordAudit(req, {
      action: 'ticket.status_updated',
      targetType: 'ticket',
      targetId: params.id,
      targetLabel: t.subject,
      before,
      after: { status: t.status, priority: t.priority, assignedAdminName: t.assignedAdminName ?? null },
    });
    return (await toTickets([t.toObject()]))[0];
  },
});

// ─── In-app feedback (beta flag button) ────────────────────────

const feedback = createAdminRouter('/feedback');

feedback.get('', {
  permission: 'feedback.view',
  query: listQuery,
  handler: async ({ query }) => {
    const filter: Record<string, unknown> = {};
    const status = filterValue(query, 'status');
    if (status) filter.status = status;
    const type = filterValue(query, 'type');
    if (type) filter.type = type;
    const ids = await usersMatching(query.q);
    if (ids) filter.$or = [{ message: searchRegex(query.q) }, { screen: searchRegex(query.q) }, { userId: { $in: ids } }];
    const [rows, total, counts] = await Promise.all([
      Feedback.find(filter).sort(mongoSort(query.sort, { createdAt: 'createdAt' })).skip(skip(query)).limit(query.pageSize).lean(),
      Feedback.countDocuments(filter),
      Feedback.aggregate<{ _id: string; n: number }>([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
    ]);
    const users = await loadUsers(rows.map((f) => f.userId));
    return listResponse(
      await Promise.all(
        rows.map(async (f) => {
          const u = users.get(String(f.userId));
          const shot = (f.attachments as { key?: string }[])[0];
          return {
            id: String(f._id),
            type: f.type,
            message: f.message,
            screenshotUrl: await fileUrl(shot?.key),
            submitterId: String(f.userId),
            submitterName: displayName(u),
            submitterRole: u?.role === 'mechanic' ? 'mechanic' : 'user',
            appVersion: f.appVersion ?? '',
            os: f.platform === 'ios' ? 'iOS' : f.platform === 'android' ? 'Android' : '',
            device: f.device ?? '',
            screenName: f.screen ?? '',
            status: f.status,
            duplicatesCount: 0,
            assignedAdminId: null,
            createdAt: iso(f.createdAt)!,
          };
        }),
      ),
      total,
      query,
      { summary: Object.fromEntries(counts.map((c) => [c._id, c.n])) },
    );
  },
});

feedback.patch('/:id', {
  permission: 'feedback.manage',
  params: idParams,
  body: z.object({ status: z.enum(['new', 'triaged', 'in_progress', 'fixed', 'wont_fix']) }),
  handler: async ({ req, params, body }) => {
    const f = await Feedback.findById(params.id);
    if (!f) throw ApiError.notFound('Feedback not found.', 'FEEDBACK_NOT_FOUND');
    const before = f.status;
    f.status = body.status;
    await f.save();
    await recordAudit(req, {
      action: 'feedback.status_updated',
      targetType: 'feedback',
      targetId: params.id,
      targetLabel: f.message.slice(0, 80),
      before: { status: before },
      after: { status: body.status },
    });
    return { ok: true, status: f.status };
  },
});

// ─── Notifications: broadcasts, templates, delivery log ───────

const notifications = createAdminRouter('/notifications');

const TEMPLATE_DESCRIPTIONS: Record<string, string> = {
  booking_request: 'Mechanic: a customer paid for a new request',
  booking_accepted: 'Customer: the mechanic accepted',
  booking_declined: 'Customer: the mechanic declined (refunded)',
  booking_expired: 'Customer: the mechanic did not reply in time (refunded)',
  booking_cancelled: 'Booking was cancelled',
  request_resolved: 'Request marked resolved',
  marked_helpful: 'Mechanic: a customer marked the help as helpful',
  new_message: 'New chat message (push only)',
  live_invite: 'Live session invite',
  payment_succeeded: 'Customer: payment went through',
  payment_failed: 'Customer: payment failed',
  refund_update: 'Refund requests and refunds',
  payout_update: 'Mechanic: payouts and payout account',
  verification_update: 'Mechanic: verification approved or rejected',
  system: 'Announcements and support replies',
};

notifications.get('/broadcasts', {
  permission: 'notifications.view',
  query: listQuery,
  handler: async ({ query }) => {
    const filter: Record<string, unknown> = {};
    const status = filterValue(query, 'status');
    if (status) filter.status = status;
    const rx = searchRegex(query.q);
    if (rx) filter.$or = [{ title: rx }, { body: rx }, { audienceSummary: rx }];
    const [rows, total, broadcasts, templates, deliveries, sent] = await Promise.all([
      Broadcast.find(filter).sort(mongoSort(query.sort, { scheduledOrSentAt: 'scheduledOrSentAt' }, { scheduledOrSentAt: -1 })).skip(skip(query)).limit(query.pageSize).lean(),
      Broadcast.countDocuments(filter),
      Broadcast.countDocuments(),
      NotificationTemplate.countDocuments({ enabled: false }),
      NotificationDelivery.countDocuments(),
      NotificationDelivery.countDocuments({ status: { $ne: 'failed' } }),
    ]);
    return listResponse(rows.map(serializeBroadcast), total, query, {
      summary: {
        totalBroadcasts: broadcasts,
        activeTemplates: NOTIFICATION_TYPES.length - templates,
        totalDeliveries: deliveries,
        deliverySuccessRate: deliveries ? Math.round((sent / deliveries) * 1000) / 10 : 100,
      },
    });
  },
});

notifications.post('/broadcasts', {
  permission: 'notifications.send',
  status: 201,
  body: z.object({
    title: z.string().trim().min(1).max(120),
    body: z.string().trim().min(1).max(1000),
    audienceSummary: z.enum(Object.keys(BROADCAST_AUDIENCES) as [BroadcastAudience, ...BroadcastAudience[]]),
    deepLink: z.string().trim().max(300).optional(),
  }),
  handler: async ({ req, admin, body }) => {
    const roles = BROADCAST_AUDIENCES[body.audienceSummary];
    const recipients = await User.find({ role: { $in: roles }, status: 'active' }, { _id: 1 }).lean();
    const b = await Broadcast.create({
      ...body,
      deepLink: body.deepLink ?? '',
      status: 'sent',
      scheduledOrSentAt: new Date(),
      recipientsCount: recipients.length,
      createdBy: admin.id,
      createdByName: admin.name,
    });
    // In-app alert for everyone, push through the queue.
    const data = { broadcastId: String(b._id), ...(body.deepLink ? { deepLink: body.deepLink } : {}) };
    for (let i = 0; i < recipients.length; i += 500) {
      const chunk = recipients.slice(i, i + 500);
      await Notification.insertMany(chunk.map((u) => ({ userId: u._id, type: 'system', title: body.title, body: body.body, data })));
      for (const u of chunk) {
        await enqueue('push', { userId: String(u._id), title: body.title, body: body.body, data: { ...data, type: 'system' }, broadcastId: String(b._id) });
      }
    }
    await recordAudit(req, {
      action: 'broadcast.sent',
      targetType: 'broadcast',
      targetId: String(b._id),
      targetLabel: body.title,
      reason: `Audience: ${body.audienceSummary}`,
      after: { recipients: recipients.length },
    });
    return serializeBroadcast(b.toObject());
  },
});

async function templateRows() {
  const overrides = new Map((await NotificationTemplate.find().lean()).map((t) => [t._id, t]));
  return NOTIFICATION_TYPES.map((type) => {
    const t = overrides.get(type);
    return {
      id: type,
      key: type,
      description: TEMPLATE_DESCRIPTIONS[type] ?? type,
      titleTemplate: t?.titleTemplate ?? '{{title}}',
      bodyTemplate: t?.bodyTemplate ?? '{{body}}',
      enabled: t?.enabled ?? true,
      updatedAt: iso(t?.updatedAt) ?? new Date(0).toISOString(),
    };
  });
}

notifications.get('/templates', { permission: 'notifications.view', handler: async () => ({ data: await templateRows() }) });

notifications.patch('/templates/:id', {
  permission: 'notifications.templates',
  params: z.object({ id: z.enum(NOTIFICATION_TYPES) }),
  body: z.object({
    titleTemplate: z.string().trim().min(1).max(200),
    bodyTemplate: z.string().trim().min(1).max(1000),
    enabled: z.boolean(),
  }),
  handler: async ({ req, params, body }) => {
    const before = (await templateRows()).find((t) => t.id === params.id);
    await NotificationTemplate.updateOne({ _id: params.id }, body, { upsert: true });
    clearTemplateCache();
    await recordAudit(req, {
      action: 'notification_template.updated',
      targetType: 'notification_template',
      targetId: params.id,
      targetLabel: params.id,
      before: before ? { titleTemplate: before.titleTemplate, bodyTemplate: before.bodyTemplate, enabled: before.enabled } : null,
      after: body,
    });
    return (await templateRows()).find((t) => t.id === params.id);
  },
});

notifications.get('/deliveries', {
  permission: 'notifications.view',
  query: listQuery,
  handler: async ({ query }) => {
    const filter: Record<string, unknown> = {};
    const status = filterValue(query, 'status');
    if (status) filter.status = status;
    const source = filterValue(query, 'source');
    if (source) filter.source = source;
    const rx = searchRegex(query.q);
    if (rx) filter.$or = [{ recipientName: rx }, { title: rx }];
    const [rows, total] = await Promise.all([
      NotificationDelivery.find(filter).sort({ createdAt: -1 }).skip(skip(query)).limit(query.pageSize).lean(),
      NotificationDelivery.countDocuments(filter),
    ]);
    return listResponse(
      rows.map((d) => ({
        id: String(d._id),
        recipientName: d.recipientName,
        source: d.source,
        title: d.title,
        status: d.status,
        error: d.error ?? null,
        attempts: d.attempts,
        createdAt: iso(d.createdAt)!,
      })),
      total,
      query,
    );
  },
});

notifications.post('/deliveries/:id/retry', {
  permission: 'notifications.send',
  params: idParams,
  handler: async ({ req, params }) => {
    const d = await NotificationDelivery.findById(params.id).lean();
    if (!d) throw ApiError.notFound('Delivery not found.', 'DELIVERY_NOT_FOUND');
    if (d.status !== 'failed') throw ApiError.conflict('Only failed deliveries can be retried.', 'NOT_FAILED');
    await enqueue('push', { userId: String(d.userId), title: d.title, body: d.body, data: d.data, deliveryId: String(d._id) });
    await recordAudit(req, { action: 'notification.retry', targetType: 'notification_delivery', targetId: params.id, targetLabel: d.title });
    const fresh = (await NotificationDelivery.findById(params.id).lean())!;
    return {
      id: String(fresh._id),
      recipientName: fresh.recipientName,
      source: fresh.source,
      status: fresh.status,
      error: fresh.error ?? null,
      createdAt: iso(fresh.createdAt)!,
    };
  },
});

export {
  transactions as transactionsRouter,
  payouts as payoutsRouter,
  earnings as earningsRouter,
  deferred as deferredRouter,
  tickets as ticketsRouter,
  feedback as feedbackAdminRouter,
  notifications as notificationsAdminRouter,
};
