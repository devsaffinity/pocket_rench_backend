import { Types } from 'mongoose';
import { ApiError } from '../../utils/errors';
import { Booking } from '../bookings/booking.model';
import { MechanicProfile } from '../mechanics/mechanic.model';
import { notify } from '../notifications/notifications.service';
import { publicUserSummaries } from '../users/users.service';
import { Review } from './review.model';

/** Rebuilds helpful/rating stats from visible reviews (after admin moderation). */
export async function recomputeMechanicReviewStats(mechanicId: Types.ObjectId | string) {
  const [agg] = await Review.aggregate<{ helpful: number; ratingCount: number; ratingSum: number }>([
    { $match: { mechanicId: new Types.ObjectId(String(mechanicId)), visible: { $ne: false }, removedAt: null } },
    {
      $group: {
        _id: null,
        helpful: { $sum: { $cond: ['$helpful', 1, 0] } },
        ratingCount: { $sum: { $cond: [{ $gt: ['$rating', 0] }, 1, 0] } },
        ratingSum: { $sum: { $ifNull: ['$rating', 0] } },
      },
    },
  ]);
  const ratingCount = agg?.ratingCount ?? 0;
  const ratingSum = agg?.ratingSum ?? 0;
  await MechanicProfile.updateOne(
    { userId: mechanicId },
    {
      'stats.helpfulCount': agg?.helpful ?? 0,
      'stats.ratingCount': ratingCount,
      'stats.ratingSum': ratingSum,
      'stats.avgRating': ratingCount ? Math.round((ratingSum / ratingCount) * 10) / 10 : 0,
    },
  );
}

/** Customer marks the mechanic's help as helpful (and optionally rates 1–5). One review per booking, editable. */
export async function reviewBooking(
  customerId: string,
  bookingId: string,
  input: { helpful: boolean; rating?: number; comment?: string },
) {
  const booking = await Booking.findOne({ _id: bookingId, customerId }).lean();
  if (!booking) throw ApiError.notFound('Booking not found');
  if (!['active', 'resolved'].includes(booking.status))
    throw ApiError.conflict('You can rate a mechanic once they have accepted your request', 'BOOKING_NOT_REVIEWABLE');

  const previous = await Review.findOne({ bookingId }).lean();
  const review = await Review.findOneAndUpdate(
    { bookingId },
    {
      $set: { helpful: input.helpful, rating: input.rating, comment: input.comment },
      $setOnInsert: { mechanicId: booking.mechanicId, customerId },
    },
    { upsert: true, returnDocument: 'after' },
  ).lean();

  await recomputeMechanicReviewStats(booking.mechanicId);

  if (input.helpful && !previous?.helpful) {
    const customer = (await publicUserSummaries([customerId])).get(customerId);
    await notify(booking.mechanicId, 'marked_helpful', {
      title: 'Marked helpful',
      body: `Your advice was marked helpful by ${customer?.fullName ?? 'a customer'}.`,
      data: { bookingId: booking._id },
    });
  }
  return { helpful: review!.helpful, rating: review!.rating ?? null, comment: review!.comment ?? null };
}
