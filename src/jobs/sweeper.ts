import { logger } from '../config/logger';
import { autoResolveStaleBookings, expireOverdueBookings } from '../modules/bookings/bookings.service';
import { refreshMechanicListing } from '../modules/mechanics/listing';
import { MechanicProfile } from '../modules/mechanics/mechanic.model';
import { releaseDueEarnings } from '../modules/payouts/ledger.service';
import { User } from '../modules/users/user.model';

/**
 * Time-based work, run every minute. Every step finds due records in MongoDB and moves each one
 * with an atomic status change, so running it on several instances at once is safe.
 */
export async function runSweep() {
  const started = Date.now();
  const results = {
    expiredBookings: await safe('expire bookings', expireOverdueBookings),
    autoResolved: await safe('auto-resolve bookings', autoResolveStaleBookings),
    releasedEarnings: await safe('release earnings', releaseDueEarnings),
    liftedSuspensions: await safe('lift suspensions', liftExpiredSuspensions),
    expiredFeatures: await safe('expire featured listings', expireFeaturedMechanics),
  };
  const did = Object.values(results).some((n) => n > 0);
  if (did) logger.info({ ...results, ms: Date.now() - started }, 'Sweep finished');
  return results;
}

/** Ends admin suspensions whose time is up and puts mechanics back in search. */
export async function liftExpiredSuspensions(): Promise<number> {
  const due = await User.find({ status: 'suspended', suspendedUntil: { $lte: new Date() } }, { _id: 1, role: 1 }).lean();
  for (const u of due) {
    const res = await User.updateOne(
      { _id: u._id, status: 'suspended', suspendedUntil: { $lte: new Date() } },
      { status: 'active', suspendedUntil: null },
    );
    if (res.modifiedCount && u.role === 'mechanic') await refreshMechanicListing(u._id);
  }
  return due.length;
}

export async function expireFeaturedMechanics(): Promise<number> {
  const res = await MechanicProfile.updateMany(
    { featured: true, featuredUntil: { $ne: null, $lte: new Date() } },
    { featured: false, featuredUntil: null },
  );
  return res.modifiedCount;
}

async function safe(name: string, fn: () => Promise<number>): Promise<number> {
  try {
    return await fn();
  } catch (err) {
    logger.error({ err }, `Sweep step failed: ${name}`);
    return 0;
  }
}
