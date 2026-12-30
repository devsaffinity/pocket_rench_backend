import type { Types } from 'mongoose';
import { logger } from '../../config/logger';
import { addDays } from '../../utils/dates';
import { MechanicProfile } from '../mechanics/mechanic.model';
import { notify } from '../notifications/notifications.service';
import { Payment } from '../payments/payment.model';
import { payments } from '../payments/provider';
import { getSettings } from '../system/settings.service';
import type { IBooking } from '../bookings/booking.model';
import { LedgerEntry, type ILedgerEntry } from './ledger.model';

type Id = string | Types.ObjectId;

/** Creates the mechanic's earning when a booking is resolved. Held for PAYOUT_RELEASE_DAYS first. */
export async function createEarning(booking: IBooking) {
  const settings = await getSettings();
  const net = booking.pricing.mechanicNetCents;
  // A partial refund issued before resolution reduces the mechanic's share proportionally.
  const loss = booking.refundedCents ? Math.round((net * booking.refundedCents) / booking.pricing.totalCents) : 0;
  const amount = Math.max(net - loss, 0);
  await LedgerEntry.updateOne(
    { bookingId: booking._id },
    {
      $setOnInsert: {
        mechanicId: booking.mechanicId,
        amountCents: amount,
        originalAmountCents: net,
        reversedCents: loss,
        status: amount > 0 ? 'pending' : 'reversed',
        releaseAt: addDays(booking.resolvedAt ?? new Date(), settings.payoutReleaseDays),
        description: `${booking.service.name} · net of ${booking.pricing.commissionPercent}% fee`,
      },
    },
    { upsert: true },
  );
}

async function transferEntry(entry: ILedgerEntry, accountId: string) {
  const payment = await Payment.findOne({ bookingId: entry.bookingId }).select('providerChargeId').lean();
  const transfer = await payments.createTransfer({
    amountCents: entry.amountCents,
    destination: accountId,
    transferGroup: `booking_${entry.bookingId}`,
    sourceChargeId: payment?.providerChargeId,
    idempotencyKey: `transfer-${entry._id}`,
    metadata: { ledgerEntryId: String(entry._id), bookingId: String(entry.bookingId) },
  });
  await LedgerEntry.updateOne(
    { _id: entry._id, status: { $in: ['pending', 'available'] } },
    { status: 'transferred', transferId: transfer.id, transferredAt: new Date(), releasedAt: entry.releasedAt ?? new Date() },
  );
}

/** Moves one entry out of "pending": to the mechanic's Stripe balance, or to "available" if they have no payout account yet. */
async function releaseEntry(entry: ILedgerEntry) {
  const claimed = await LedgerEntry.findOneAndUpdate(
    { _id: entry._id, status: 'pending', releaseAt: { $lte: new Date() } },
    { status: 'available', releasedAt: new Date() },
    { returnDocument: 'after' },
  ).lean();
  if (!claimed) return;
  const profile = await MechanicProfile.findOne({ userId: claimed.mechanicId }).select('stripeAccountId payoutsEnabled').lean();
  if (profile?.payoutsEnabled && profile.stripeAccountId) {
    try {
      await transferEntry(claimed, profile.stripeAccountId);
    } catch (err) {
      logger.error({ err, entryId: String(claimed._id) }, 'Transfer failed; earning stays available');
    }
  }
}

export async function releaseDueEarnings(): Promise<number> {
  const due = await LedgerEntry.find({ status: 'pending', releaseAt: { $lte: new Date() } }).limit(200).lean();
  for (const entry of due) await releaseEntry(entry);
  return due.length;
}

/** After a mechanic finishes payout setup: send everything that was waiting. */
export async function transferAvailableEarnings(mechanicId: Id) {
  const profile = await MechanicProfile.findOne({ userId: mechanicId }).select('stripeAccountId payoutsEnabled').lean();
  if (!profile?.payoutsEnabled || !profile.stripeAccountId) return 0;
  const entries = await LedgerEntry.find({ mechanicId, status: 'available' }).lean();
  for (const entry of entries) {
    try {
      await transferEntry(entry, profile.stripeAccountId);
    } catch (err) {
      logger.error({ err, entryId: String(entry._id) }, 'Transfer failed');
    }
  }
  return entries.length;
}

/** Refund request opened → freeze the earning so it isn't paid out while under review. */
export async function holdEarning(bookingId: Id) {
  const entry = await LedgerEntry.findOne({ bookingId, status: { $in: ['pending', 'available'] } });
  if (!entry) return;
  entry.statusBeforeHold = entry.status;
  entry.status = 'on_hold';
  await entry.save();
}

export async function releaseHold(bookingId: Id) {
  const entry = await LedgerEntry.findOne({ bookingId, status: 'on_hold' });
  if (!entry) return;
  entry.status = entry.statusBeforeHold === 'available' ? 'available' : 'pending';
  entry.statusBeforeHold = undefined;
  await entry.save();
  if (entry.status === 'pending' && entry.releaseAt <= new Date()) await releaseEntry(entry.toObject());
  if (entry.status === 'available') await transferAvailableEarnings(entry.mechanicId);
}

/** A refund was issued: reduce the mechanic's share proportionally (reversing the transfer if already sent). */
export async function applyRefundToEarning(booking: IBooking, refundCents: number) {
  const entry = await LedgerEntry.findOne({ bookingId: booking._id });
  if (!entry) return; // not resolved yet: createEarning accounts for refundedCents later
  const loss = Math.min(Math.round((entry.originalAmountCents * refundCents) / booking.pricing.totalCents), entry.amountCents);
  if (loss <= 0) return releaseHold(booking._id);

  if (entry.status === 'transferred' && entry.transferId) {
    await payments.reverseTransfer(entry.transferId, loss, `reversal-${entry._id}-${entry.reversedCents + loss}`);
  }
  entry.amountCents -= loss;
  entry.reversedCents += loss;
  if (entry.amountCents <= 0) {
    entry.status = 'reversed';
  } else if (entry.status === 'on_hold') {
    entry.status = entry.statusBeforeHold === 'available' ? 'available' : 'pending';
  }
  entry.statusBeforeHold = undefined;
  await entry.save();

  await notify(booking.mechanicId, 'refund_update', {
    title: 'Refund issued',
    body: `$${(loss / 100).toFixed(2)} was deducted from your earnings for "${booking.service.name}".`,
    data: { bookingId: booking._id },
  });
}
