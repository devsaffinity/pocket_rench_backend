import { z } from 'zod';
import { createRouter } from '../../core/router';
import { idParams, objectId, pageQuery } from '../../utils/validation';
import { reviewBooking } from '../reviews/reviews.service';
import { BOOKING_STATUSES } from './booking.model';
import * as bookings from './bookings.service';

const r = createRouter('/bookings', 'Bookings');

r.post('/quote', {
  summary: 'Price breakdown before checkout (best offer applied automatically)',
  auth: ['customer'],
  body: z.object({ mechanicId: objectId, serviceId: objectId, offerId: objectId.optional() }),
  handler: ({ user, body }) => bookings.quote(user.id, body),
});

r.post('/', {
  summary: 'Checkout: create a booking and a payment for it',
  description:
    'Returns the PaymentSheet config (paymentIntentClientSecret, customerId, ephemeralKey, publishableKey). ' +
    'Present the Stripe PaymentSheet in the app. The booking becomes "awaiting_mechanic" once the payment ' +
    'succeeds (via webhook), and the app is told over the socket (payment:updated). ' +
    'With PAYMENTS_DRIVER=mock, call POST /dev/payments/{bookingId}/succeed instead.',
  auth: ['customer'],
  status: 201,
  body: z.object({
    mechanicId: objectId,
    serviceId: objectId,
    requestId: objectId.describe('"Which request is this for?"'),
    offerId: objectId.optional(),
  }),
  handler: ({ user, body }) => bookings.createBooking(user.id, body),
});

r.get('/', {
  summary: "Customer's bookings",
  auth: ['customer'],
  query: pageQuery.extend({ status: z.enum(BOOKING_STATUSES).optional() }),
  handler: ({ user, query }) => bookings.listCustomerBookings(user.id, query.status, query.page, query.limit),
});

r.get('/:id', {
  summary: 'Booking details (customer or mechanic)',
  auth: true,
  params: idParams,
  handler: ({ user, params }) => bookings.getBookingForParticipant(user.id, params.id),
});

r.post('/:id/cancel', {
  summary: 'Customer cancels (before payment, or before the mechanic accepts: full refund)',
  auth: ['customer'],
  params: idParams,
  handler: ({ user, params }) => bookings.cancelBooking(user.id, params.id),
});

r.post('/:id/resolve', {
  summary: 'Customer marks the booking resolved (same as resolving the request)',
  auth: ['customer'],
  params: idParams,
  handler: ({ user, params }) => bookings.resolveBooking(user, params.id),
});

r.post('/:id/review', {
  summary: 'Mark the mechanic as helpful / rate them',
  auth: ['customer'],
  params: idParams,
  body: z.object({
    helpful: z.boolean(),
    rating: z.number().int().min(1).max(5).optional(),
    comment: z.string().trim().max(1000).optional(),
  }),
  handler: ({ user, params, body }) => reviewBooking(user.id, params.id, body),
});

r.post('/:id/accept', {
  summary: 'Mechanic accepts the request',
  auth: ['mechanic'],
  params: idParams,
  handler: ({ user, params }) => bookings.acceptBooking(user.id, params.id),
});

r.post('/:id/decline', {
  summary: 'Mechanic declines (customer is refunded in full)',
  auth: ['mechanic'],
  params: idParams,
  body: z.object({ reason: z.string().trim().max(300).optional() }),
  handler: ({ user, params, body }) => bookings.declineBooking(user.id, params.id, body.reason),
});

// ─── Mechanic side ────────────────────────────────────────────

const m = createRouter('/mechanic', 'Mechanic: Requests');

m.get('/dashboard', {
  summary: 'Mechanic home: activity + requests waiting for a response',
  auth: ['mechanic'],
  handler: ({ user }) => bookings.mechanicDashboard(user.id),
});

m.get('/bookings', {
  summary: 'Service Requests (tabs: all / pending / active / resolved / closed)',
  auth: ['mechanic'],
  query: pageQuery.extend({ tab: z.enum(['all', 'pending', 'active', 'resolved', 'closed']).default('all') }),
  handler: ({ user, query }) => bookings.listMechanicBookings(user.id, query.tab, query.page, query.limit),
});

export const bookingsRouter = r;
export const mechanicBookingsRouter = m;
