import { z } from 'zod';
import { Booking } from '../bookings/booking.model';
import { MechanicProfile } from '../mechanics/mechanic.model';
import { Report } from '../reports/report.model';
import { SupportRequest } from '../requests/request.model';
import { SupportTicket } from '../support/ticket.model';
import { getSettings } from '../system/settings.service';
import { User } from '../users/user.model';
import { AuditLog } from './core/admin.models';
import { createAdminRouter } from './core/admin-router';
import { serializeAudit } from './core/audit';
import { catalogNames, toSupportRequests, toVerificationApplications } from './core/mappers';

const DAY = 86_400_000;
const range = z.object({ range: z.enum(['7d', '30d', '90d']).default('30d') });
const daysOf = (r: '7d' | '30d' | '90d') => (r === '7d' ? 7 : r === '90d' ? 90 : 30);

/** % change between this period and the one before it (one decimal). */
const delta = (now: number, before: number) => (before ? Math.round(((now - before) / before) * 1000) / 10 : now ? 100 : 0);

async function avgFirstResponse(from: Date, to: Date) {
  const [r] = await Booking.aggregate<{ avg: number | null }>([
    { $match: { paidAt: { $gte: from, $lt: to }, acceptedAt: { $ne: null } } },
    { $group: { _id: null, avg: { $avg: { $subtract: ['$acceptedAt', '$paidAt'] } } } },
  ]);
  return r?.avg ? Math.round(r.avg / 60_000) : 0;
}

const r = createAdminRouter();

r.get('/dashboard', {
  permission: 'dashboard.view',
  query: range,
  handler: async ({ query }) => {
    const days = daysOf(query.range);
    const now = new Date();
    const from = new Date(+now - days * DAY);
    const prev = new Date(+from - days * DAY);
    const settings = await getSettings();

    const [
      activeUsers,
      usersNow,
      usersBefore,
      verifiedMechanics,
      mechanicsNow,
      mechanicsBefore,
      periodRequests,
      prevRequests,
      urgentOpen,
      pending,
      openReports,
      openTickets,
      responseNow,
      responseBefore,
      recentAudit,
      names,
    ] = await Promise.all([
      User.countDocuments({ role: 'customer', status: 'active' }),
      User.countDocuments({ role: 'customer', createdAt: { $gte: from } }),
      User.countDocuments({ role: 'customer', createdAt: { $gte: prev, $lt: from } }),
      MechanicProfile.countDocuments({ verificationStatus: 'verified', isListed: true }),
      MechanicProfile.countDocuments({ verifiedAt: { $gte: from } }),
      MechanicProfile.countDocuments({ verifiedAt: { $gte: prev, $lt: from } }),
      SupportRequest.find({ createdAt: { $gte: from }, removedAt: null }, { category: 1, status: 1, urgency: 1, createdAt: 1 }).lean(),
      SupportRequest.countDocuments({ createdAt: { $gte: prev, $lt: from }, removedAt: null }),
      SupportRequest.find({ urgency: 'urgent', status: { $in: ['open', 'in_progress'] }, removedAt: null }).sort({ createdAt: 1 }).limit(6).lean(),
      MechanicProfile.find({ verificationStatus: 'pending' }).sort({ 'onboarding.submittedAt': 1 }).lean(),
      Report.countDocuments({ status: 'open' }),
      SupportTicket.countDocuments({ status: 'open' }),
      avgFirstResponse(from, now),
      avgFirstResponse(prev, from),
      AuditLog.find().sort({ createdAt: -1 }).limit(6).lean(),
      catalogNames(),
    ]);

    const slaMs = settings.marketplace.verificationSlaMinutes * 60_000;
    const bucketCount = query.range === '7d' ? 7 : query.range === '30d' ? 10 : 12;
    const step = Math.max(1, Math.floor(days / bucketCount)) * DAY;
    const trend = Array.from({ length: bucketCount }, (_, i) => {
      const end = +now - (bucketCount - 1 - i) * step;
      const start = end - step;
      const inBucket = periodRequests.filter((x) => +x.createdAt > start && +x.createdAt <= end);
      return {
        label: new Date(end).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }),
        requests: inBucket.length,
        resolved: inBucket.filter((x) => x.status === 'resolved').length,
        urgent: inBucket.filter((x) => x.urgency === 'urgent').length,
      };
    });
    const bySpec = new Map<string, number>();
    for (const x of periodRequests) {
      const label = names.specialties.get(x.category) ?? x.category;
      bySpec.set(label, (bySpec.get(label) ?? 0) + 1);
    }

    return {
      range: query.range,
      kpis: {
        activeUsers,
        usersDelta: delta(usersNow, usersBefore),
        verifiedMechanics,
        liveMechanics: 0,
        mechanicsDelta: delta(mechanicsNow, mechanicsBefore),
        periodRequests: periodRequests.length,
        urgentOpenRequests: await SupportRequest.countDocuments({ urgency: 'urgent', status: { $in: ['open', 'in_progress'] }, removedAt: null }),
        requestsDelta: delta(periodRequests.length, prevRequests),
        avgFirstResponseMinutes: responseNow,
        responseDelta: delta(responseNow, responseBefore),
        pendingVerifications: pending.length,
        slaBreachedVerifications: pending.filter((p) => +now - +(p.onboarding.submittedAt ?? p.updatedAt) >= slaMs).length,
        openReportsAndTickets: openReports + openTickets,
      },
      trend,
      bySpecialty: [...bySpec.entries()]
        .map(([specialty, requests]) => ({ specialty, requests }))
        .sort((a, b) => b.requests - a.requests)
        .slice(0, 6),
      verificationQueue: await toVerificationApplications(pending.slice(0, 6), names),
      urgentRequests: await toSupportRequests(urgentOpen, names),
      recentAudit: recentAudit.map(serializeAudit),
    };
  },
});

r.get('/analytics', {
  permission: 'analytics.view',
  query: z.object({ period: z.enum(['7d', '30d', '90d']).default('30d') }),
  handler: async ({ query }) => {
    const days = daysOf(query.period);
    const now = new Date();
    const from = new Date(+now - days * DAY);
    const weekly = query.period === '90d';
    const bucketMs = (weekly ? 7 : 1) * DAY;
    const points = weekly ? 13 : days;

    const [requests, bookings, newUsers, activeMechanics, names, activeByDay] = await Promise.all([
      SupportRequest.find({ createdAt: { $gte: from }, removedAt: null }, { category: 1, status: 1, createdAt: 1 }).lean(),
      Booking.find({ paidAt: { $gte: from }, status: { $in: ['awaiting_mechanic', 'active', 'resolved'] } }, { pricing: 1, paidAt: 1, mechanicId: 1, acceptedAt: 1, refundStatus: 1 }).lean(),
      User.countDocuments({ role: 'customer', createdAt: { $gte: from } }),
      Booking.distinct('mechanicId', { acceptedAt: { $gte: from } }),
      catalogNames(),
      User.aggregate<{ _id: string; n: number }>([
        { $match: { lastLoginAt: { $gte: from } } },
        { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$lastLoginAt' } }, n: { $sum: 1 } } },
      ]),
    ]);
    const revenueOf = (b: (typeof bookings)[number]) => (b.refundStatus === 'full' ? 0 : b.pricing.serviceFeeCents + b.pricing.commissionCents);
    const activeMap = new Map(activeByDay.map((a) => [a._id, a.n]));
    const timeseries = Array.from({ length: points }, (_, i) => {
      const end = +now - (points - 1 - i) * bucketMs;
      const start = end - bucketMs;
      const day = new Date(end).toISOString().slice(0, 10);
      return {
        date: day,
        requests: requests.filter((x) => +x.createdAt > start && +x.createdAt <= end).length,
        revenueCents: bookings.filter((b) => b.paidAt && +b.paidAt > start && +b.paidAt <= end).reduce((s, b) => s + revenueOf(b), 0),
        activeUsers: weekly ? 0 : (activeMap.get(day) ?? 0),
      };
    });

    const catCount = new Map<string, number>();
    for (const x of requests) {
      const label = names.specialties.get(x.category) ?? x.category;
      catCount.set(label, (catCount.get(label) ?? 0) + 1);
    }
    const profiles = await MechanicProfile.find({ userId: { $in: bookings.map((b) => b.mechanicId) } }, { userId: 1, trade: 1 }).lean();
    const tradeOf = new Map(profiles.map((p) => [String(p.userId), p.trade ? (names.trades.get(p.trade) ?? p.trade) : 'Other']));
    const tradeCount = new Map<string, number>();
    for (const b of bookings) {
      const t = tradeOf.get(String(b.mechanicId)) ?? 'Other';
      tradeCount.set(t, (tradeCount.get(t) ?? 0) + 1);
    }
    const responded = bookings.filter((b) => b.acceptedAt && b.paidAt);
    return {
      kpis: {
        totalRevenueCents: bookings.reduce((s, b) => s + revenueOf(b), 0),
        activeSubscriptions: 0,
        requestsResolutionRate: requests.length ? Math.round((requests.filter((x) => x.status === 'resolved').length / requests.length) * 1000) / 10 : 0,
        avgResponseMinutes: responded.length
          ? Math.round(responded.reduce((s, b) => s + (+b.acceptedAt! - +b.paidAt!), 0) / responded.length / 60_000)
          : 0,
        newUsers,
        activeMechanics: activeMechanics.length,
      },
      timeseries,
      categories: [...catCount.entries()]
        .map(([category, count]) => ({ category, count, percentage: requests.length ? Math.round((count / requests.length) * 1000) / 10 : 0 }))
        .sort((a, b) => b.count - a.count),
      trades: [...tradeCount.entries()].map(([trade, count]) => ({ trade, count })).sort((a, b) => b.count - a.count),
    };
  },
});

export default r;
