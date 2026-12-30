import { z } from 'zod';
import { createRouter } from '../../core/router';
import { runSweep } from '../../jobs/sweeper';
import { ApiError } from '../../utils/errors';
import { idParams, objectId } from '../../utils/validation';
import { Booking } from '../bookings/booking.model';
import { onPaymentFailed, onPaymentSucceeded } from '../bookings/bookings.service';
import { reviewVerification } from '../mechanics/mechanics.service';
import { Payment } from '../payments/payment.model';
import { payments } from '../payments/provider';
import { LedgerEntry } from '../payouts/ledger.model';
import { syncConnectedAccount } from '../payouts/payouts.service';
import { decideRefundCase } from '../refunds/refunds.service';

/**
 * Development & QA helpers. Never mounted in production.
 * They stand in for Stripe (mock payments) and the admin panel (approvals) until those are wired up.
 */
const r = createRouter('/dev', 'Dev tools (non-production)');

async function paymentForBooking(bookingId: string) {
  const payment = await Payment.findOne({ bookingId });
  if (!payment) throw ApiError.notFound('Payment not found');
  return payment;
}

r.post('/payments/:id/succeed', {
  summary: 'Mock payments: simulate a successful payment for booking {id}',
  params: idParams,
  handler: async ({ params }) => {
    if (payments.name !== 'mock') throw ApiError.badRequest('Only available with PAYMENTS_DRIVER=mock');
    const payment = await paymentForBooking(params.id);
    await onPaymentSucceeded(payment.providerPaymentIntentId);
    return { bookingStatus: (await Booking.findById(params.id).lean())?.status };
  },
});

r.post('/payments/:id/fail', {
  summary: 'Mock payments: simulate a declined card for booking {id}',
  params: idParams,
  handler: async ({ params }) => {
    if (payments.name !== 'mock') throw ApiError.badRequest('Only available with PAYMENTS_DRIVER=mock');
    const payment = await paymentForBooking(params.id);
    await onPaymentFailed(payment.providerPaymentIntentId, {
      code: 'card_declined',
      message: 'Your bank declined Visa •••• 4242 (insufficient funds).',
    });
    return { paymentStatus: 'failed' };
  },
});

r.get('/payouts/onboarding-complete', {
  summary: 'Mock payments: the "onboarding" URL returned in mock mode lands here',
  query: z.object({ account: z.string() }),
  handler: async ({ query }) => {
    await syncConnectedAccount(query.account);
    return { done: true, message: 'Payout account connected (mock). You can close this page.' };
  },
});

r.post('/mechanics/:id/verification', {
  summary: 'Approve / reject a mechanic verification (admin stand-in)',
  params: idParams,
  body: z.object({ approve: z.boolean(), reason: z.string().optional() }),
  handler: ({ params, body }) => reviewVerification(params.id, body),
});

r.post('/refunds/:id/decision', {
  summary: 'Approve / reject a refund request (admin stand-in)',
  params: idParams,
  body: z.object({ approve: z.boolean(), approvedCents: z.number().int().positive().optional(), note: z.string().optional() }),
  handler: ({ params, body }) => decideRefundCase(params.id, body),
});

r.post('/time-travel', {
  summary: 'Make a booking\'s deadlines due now (accept window, auto-resolve, payout release), then run the sweeper',
  body: z.object({ bookingId: objectId }),
  handler: async ({ body }) => {
    const past = new Date(Date.now() - 1000);
    await Booking.updateOne({ _id: body.bookingId, status: 'awaiting_mechanic' }, { respondBy: past });
    await Booking.updateOne({ _id: body.bookingId, status: 'active' }, { autoResolveAt: past });
    await LedgerEntry.updateOne({ bookingId: body.bookingId, status: 'pending' }, { releaseAt: past });
    return runSweep();
  },
});

r.post('/sweep', {
  summary: 'Run the scheduled jobs now',
  handler: () => runSweep(),
});

export default r;
