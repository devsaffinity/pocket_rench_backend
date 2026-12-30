import { Types } from 'mongoose';
import { logger } from '../../config/logger';
import { nextWeekdayUtc, startOfMonthUtc, startOfWeekUtc, startOfYearUtc } from '../../utils/dates';
import { ApiError } from '../../utils/errors';
import { formatUsd } from '../../utils/money';
import { toPage, skipFor } from '../../utils/pagination';
import { Booking } from '../bookings/booking.model';
import { MechanicProfile, type IMechanicProfile, type PayoutStatus } from '../mechanics/mechanic.model';
import { notify } from '../notifications/notifications.service';
import { payments, type ConnectedAccountInfo } from '../payments/provider';
import { RefundCase } from '../refunds/refund.model';
import { User } from '../users/user.model';
import { LedgerEntry, type ILedgerEntry } from './ledger.model';
import { transferAvailableEarnings } from './ledger.service';
import { Payout, type IPayout, type PayoutRecordStatus } from './payout.model';

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

async function profileOf(mechanicId: string) {
  const profile = await MechanicProfile.findOne({ userId: mechanicId });
  if (!profile) throw ApiError.notFound('Mechanic profile not found');
  return profile;
}

function nextPayoutDate(profile: IMechanicProfile): Date | null {
  if (!profile.payoutsEnabled) return null;
  const { interval, weeklyAnchor, monthlyAnchor } = profile.payoutSchedule;
  const now = new Date();
  if (interval === 'daily') return nextWeekdayUtc((now.getUTCDay() + 1) % 7, now);
  if (interval === 'monthly') {
    const day = monthlyAnchor ?? 1;
    const thisMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), day));
    return thisMonth > now ? thisMonth : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, day));
  }
  return nextWeekdayUtc(Math.max(WEEKDAYS.indexOf(weeklyAnchor ?? 'monday'), 0), now);
}

function scheduleLabel(profile: IMechanicProfile) {
  const s = profile.payoutSchedule;
  if (s.interval === 'daily') return 'Daily';
  if (s.interval === 'monthly') return `Monthly · day ${s.monthlyAnchor ?? 1}`;
  const day = s.weeklyAnchor ?? 'monday';
  return `Weekly · every ${day[0]!.toUpperCase()}${day.slice(1)}`;
}

// ─── Payout account (Stripe Connect Express) ───────────────────

function serializeAccount(profile: IMechanicProfile) {
  return {
    status: profile.payoutStatus,
    payoutsEnabled: profile.payoutsEnabled,
    destination: profile.payoutDestination?.last4 ? profile.payoutDestination : null,
    schedule: { ...profile.payoutSchedule, label: scheduleLabel(profile) },
    minimumPayoutCents: 2500,
    steps: [
      { key: 'account_added', label: 'Bank account added', done: Boolean(profile.payoutDestination?.last4) },
      {
        key: 'verification',
        label: 'Identity & account verification',
        done: profile.payoutsEnabled,
        current: ['verifying', 'requires_action'].includes(profile.payoutStatus),
        note:
          profile.payoutStatus === 'requires_action'
            ? 'Our payment partner needs more information. Tap "Continue setup".'
            : 'Our payment partner is checking your details. Usually under 1 business day.',
      },
      { key: 'ready', label: 'Ready for payouts', done: profile.payoutsEnabled },
    ],
  };
}

export async function getPayoutAccount(mechanicId: string, refresh = false) {
  let profile = await profileOf(mechanicId);
  if (refresh && profile.stripeAccountId) profile = await syncConnectedAccount(profile.stripeAccountId) ?? profile;
  return serializeAccount(profile);
}

/**
 * "Set Up Payouts" → returns a Stripe-hosted onboarding URL. Stripe collects bank / debit card and
 * identity details directly, so account numbers never touch our servers.
 */
export async function startPayoutOnboarding(mechanicId: string, businessType: 'individual' | 'company') {
  const profile = await profileOf(mechanicId);
  if (!profile.stripeAccountId) {
    const user = await User.findById(mechanicId).lean();
    profile.stripeAccountId = await payments.createConnectedAccount({ userId: mechanicId, email: user?.email, businessType });
    profile.payoutStatus = 'onboarding';
    await profile.save();
  }
  const url = await payments.createOnboardingLink(profile.stripeAccountId);
  return { onboardingUrl: url, account: serializeAccount(profile) };
}

function deriveStatus(info: ConnectedAccountInfo): PayoutStatus {
  if (info.payoutsEnabled) return 'active';
  if (info.disabledReason && info.disabledReason.startsWith('rejected')) return 'disabled';
  if (!info.detailsSubmitted) return 'onboarding';
  return info.requirementsDue.length ? 'requires_action' : 'verifying';
}

/** Pulls the latest account state from Stripe (account.updated webhook, or manual refresh). */
export async function syncConnectedAccount(accountId: string) {
  const profile = await MechanicProfile.findOne({ stripeAccountId: accountId });
  if (!profile) return null;
  const info = await payments.getAccount(accountId);
  const wasEnabled = profile.payoutsEnabled;
  profile.payoutsEnabled = info.payoutsEnabled;
  profile.payoutStatus = deriveStatus(info);
  if (info.externalAccount) profile.payoutDestination = info.externalAccount;
  await profile.save();

  if (!wasEnabled && info.payoutsEnabled) {
    await transferAvailableEarnings(profile.userId);
    await notify(profile.userId, 'payout_update', {
      title: 'Payouts are ready',
      body: 'Your payout account is verified. Earnings will be paid out on your schedule.',
    });
  } else if (wasEnabled && !info.payoutsEnabled) {
    await notify(profile.userId, 'payout_update', {
      title: 'Payouts on hold',
      body: 'Our payment partner needs more information before we can send money. Earnings keep adding to your balance.',
    });
  }
  return profile;
}

export async function updatePayoutSchedule(
  mechanicId: string,
  schedule: { interval: 'daily' | 'weekly' | 'monthly'; weeklyAnchor?: string; monthlyAnchor?: number },
) {
  const profile = await profileOf(mechanicId);
  if (profile.stripeAccountId) await payments.updatePayoutSchedule(profile.stripeAccountId, schedule);
  profile.payoutSchedule = {
    interval: schedule.interval,
    weeklyAnchor: schedule.interval === 'weekly' ? (schedule.weeklyAnchor ?? 'monday') : undefined,
    monthlyAnchor: schedule.interval === 'monthly' ? (schedule.monthlyAnchor ?? 1) : undefined,
  };
  await profile.save();
  return serializeAccount(profile);
}

// ─── Earnings ──────────────────────────────────────────────────

type ActivityStatus = 'pending' | 'released' | 'on_hold' | 'disputed' | 'refunded';

async function serializeActivity(entries: ILedgerEntry[], profile: IMechanicProfile) {
  const bookings = await Booking.find({ _id: { $in: entries.map((e) => e.bookingId) } })
    .populate<{ requestId: { title: string } }>('requestId', 'title')
    .select('requestId service resolvedAt')
    .lean();
  const bookingById = new Map(bookings.map((b) => [String(b._id), b]));
  const openCases = await RefundCase.find({ bookingId: { $in: entries.map((e) => e.bookingId) }, status: 'under_review' })
    .select('bookingId')
    .lean();
  const disputed = new Set(openCases.map((c) => String(c.bookingId)));

  return entries.map((e) => {
    const b = bookingById.get(String(e.bookingId));
    let status: ActivityStatus;
    if (e.status === 'reversed') status = 'refunded';
    else if (e.status === 'on_hold') status = disputed.has(String(e.bookingId)) ? 'disputed' : 'on_hold';
    else if (e.status === 'pending') status = 'pending';
    else if (e.status === 'available' && !profile.payoutsEnabled) status = 'on_hold';
    else status = 'released';
    return {
      id: String(e._id),
      bookingId: String(e.bookingId),
      title: b?.requestId?.title ?? b?.service.name ?? 'Request',
      subtitle:
        status === 'refunded'
          ? 'Refunded to customer'
          : status === 'disputed'
            ? 'Customer dispute'
            : `${b?.service.name ?? ''} · ${e.description.split('·')[1]?.trim() ?? ''}`.trim(),
      amountCents: status === 'refunded' ? -e.reversedCents : e.amountCents,
      status,
      releaseAt: e.releaseAt,
      date: e.createdAt,
    };
  });
}

export async function earningsSummary(mechanicId: string) {
  const profile = await profileOf(mechanicId);
  const id = new Types.ObjectId(mechanicId);
  const [buckets, recent, monthPayouts] = await Promise.all([
    LedgerEntry.aggregate<{ _id: string; total: number }>([
      { $match: { mechanicId: id, status: { $in: ['pending', 'on_hold', 'available'] } } },
      { $group: { _id: '$status', total: { $sum: '$amountCents' } } },
    ]),
    LedgerEntry.find({ mechanicId }).sort({ createdAt: -1 }).limit(5).lean(),
    Payout.find({ mechanicId, status: 'paid', arrivalDate: { $gte: startOfMonthUtc() } }).lean(),
  ]);
  const sum = (s: string) => buckets.find((b) => b._id === s)?.total ?? 0;

  let stripeAvailable = 0;
  let stripePending = 0;
  if (profile.stripeAccountId && profile.payoutsEnabled) {
    try {
      const bal = await payments.getAccountBalance(profile.stripeAccountId);
      stripeAvailable = bal.availableCents;
      stripePending = bal.pendingCents;
    } catch (err) {
      logger.warn({ err }, 'Could not load connected account balance');
    }
  }

  // Weekly bars for the current month (by payout arrival date).
  const weeks = new Map<string, number>();
  for (let d = startOfWeekUtc(startOfMonthUtc()); d <= new Date(); d = new Date(d.getTime() + 7 * 86_400_000))
    weeks.set(d.toISOString().slice(0, 10), 0);
  for (const p of monthPayouts) {
    const key = startOfWeekUtc(p.arrivalDate ?? p.createdAt).toISOString().slice(0, 10);
    weeks.set(key, (weeks.get(key) ?? 0) + p.amountCents);
  }

  return {
    availableCents: sum('available') + stripeAvailable + stripePending,
    pendingCents: sum('pending') + sum('on_hold'),
    onHoldCents: sum('on_hold'),
    payoutsPaused: !profile.payoutsEnabled,
    payoutStatus: profile.payoutStatus,
    nextPayoutDate: nextPayoutDate(profile),
    paidOutThisMonthCents: monthPayouts.reduce((s, p) => s + p.amountCents, 0),
    weekly: [...weeks.entries()].map(([weekStart, amountCents]) => ({ weekStart, amountCents })),
    recentActivity: await serializeActivity(recent, profile),
  };
}

export async function earningsActivity(mechanicId: string, page: number, limit: number) {
  const profile = await profileOf(mechanicId);
  const [items, total] = await Promise.all([
    LedgerEntry.find({ mechanicId }).sort({ createdAt: -1 }).skip(skipFor(page, limit)).limit(limit).lean(),
    LedgerEntry.countDocuments({ mechanicId }),
  ]);
  return toPage(await serializeActivity(items, profile), total, page, limit);
}

export async function earningsCsv(mechanicId: string): Promise<string> {
  const profile = await profileOf(mechanicId);
  const entries = await LedgerEntry.find({ mechanicId }).sort({ createdAt: -1 }).limit(5000).lean();
  const rows = await serializeActivity(entries, profile);
  const esc = (v: string) => `"${v.replace(/"/g, '""')}"`;
  return [
    'date,title,details,status,amount_usd',
    ...rows.map((r) =>
      [r.date.toISOString().slice(0, 10), esc(r.title), esc(r.subtitle), r.status, (r.amountCents / 100).toFixed(2)].join(','),
    ),
  ].join('\n');
}

// ─── Payout history ────────────────────────────────────────────

function serializePayout(p: IPayout) {
  const dest = p.destination?.last4 ? `${p.destination.bankName ?? 'Bank'} ${p.destination.last4}` : null;
  return {
    id: String(p._id),
    amountCents: p.amountCents,
    status: p.status,
    method: p.method,
    arrivalDate: p.arrivalDate ?? null,
    destination: dest,
    failureMessage: p.failureMessage ?? null,
    createdAt: p.createdAt,
  };
}

export async function listPayouts(mechanicId: string, tab: 'all' | 'paid' | 'issues', page: number, limit: number) {
  const profile = await profileOf(mechanicId);
  const filter: Record<string, unknown> = { mechanicId };
  if (tab === 'paid') filter.status = 'paid';
  if (tab === 'issues') filter.status = { $in: ['failed', 'canceled'] };
  const [items, total, yearAgg, summary] = await Promise.all([
    Payout.find(filter).sort({ createdAt: -1 }).skip(skipFor(page, limit)).limit(limit).lean(),
    Payout.countDocuments(filter),
    Payout.aggregate<{ total: number }>([
      { $match: { mechanicId: new Types.ObjectId(mechanicId), status: 'paid', arrivalDate: { $gte: startOfYearUtc() } } },
      { $group: { _id: null, total: { $sum: '$amountCents' } } },
    ]),
    earningsSummary(mechanicId),
  ]);
  const next = nextPayoutDate(profile);
  return {
    paidOutThisYearCents: yearAgg[0]?.total ?? 0,
    destination: profile.payoutDestination?.last4 ? profile.payoutDestination : null,
    schedule: scheduleLabel(profile),
    upcoming:
      summary.availableCents > 0
        ? {
            amountCents: summary.availableCents,
            date: next,
            status: profile.payoutsEnabled ? 'scheduled' : 'on_hold',
            note: profile.payoutsEnabled ? null : 'Finish payout setup to receive this',
          }
        : null,
    ...toPage(items.map(serializePayout), total, page, limit),
  };
}

/** payout.created / updated / paid / failed on a connected account. */
export async function upsertPayoutFromProvider(
  accountId: string,
  payout: {
    id: string;
    amount: number;
    currency: string;
    status: string;
    method?: string;
    arrival_date?: number;
    failure_code?: string | null;
    failure_message?: string | null;
  },
) {
  const profile = await MechanicProfile.findOne({ stripeAccountId: accountId }).lean();
  if (!profile) return;
  const status = (['pending', 'in_transit', 'paid', 'failed', 'canceled'].includes(payout.status)
    ? payout.status
    : 'pending') as PayoutRecordStatus;
  const previous = await Payout.findOneAndUpdate(
    { providerPayoutId: payout.id },
    {
      mechanicId: profile.userId,
      stripeAccountId: accountId,
      amountCents: payout.amount,
      currency: payout.currency,
      status,
      method: payout.method === 'instant' ? 'instant' : 'standard',
      arrivalDate: payout.arrival_date ? new Date(payout.arrival_date * 1000) : undefined,
      failureCode: payout.failure_code ?? undefined,
      failureMessage: payout.failure_message ?? undefined,
      destination: profile.payoutDestination,
    },
    { upsert: true },
  ).lean();
  if (previous?.status === status) return;
  if (status === 'paid')
    await notify(profile.userId, 'payout_update', {
      title: 'Payout sent',
      body: `${formatUsd(payout.amount)} was paid out to your account.`,
    });
  if (status === 'failed')
    await notify(profile.userId, 'payout_update', {
      title: 'Payout failed',
      body: `Your bank rejected a ${formatUsd(payout.amount)} payout. Check your payout account details.`,
    });
}
