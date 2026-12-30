import express, { Router, type Request, type Response } from 'express';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import * as bookings from '../bookings/bookings.service';
import { holdEarning } from '../payouts/ledger.service';
import { syncConnectedAccount, upsertPayoutFromProvider } from '../payouts/payouts.service';
import { Payment, WebhookEvent } from './payment.model';
import { payments, type ProviderEvent } from './provider';

type Obj = Record<string, unknown> & { id: string };

async function handlePlatformEvent(event: ProviderEvent) {
  const obj = event.data.object as Obj;
  switch (event.type) {
    case 'payment_intent.succeeded':
      return bookings.onPaymentSucceeded(obj.id);
    case 'payment_intent.processing':
      return bookings.onPaymentProcessing(obj.id);
    case 'payment_intent.payment_failed': {
      const err = obj.last_payment_error as { code?: string; message?: string } | null;
      return bookings.onPaymentFailed(obj.id, { code: err?.code, message: err?.message });
    }
    case 'charge.dispute.created': {
      // Card chargeback raised with the bank: freeze the mechanic's earning while it's handled.
      const pi = obj.payment_intent as string | undefined;
      const payment = pi ? await Payment.findOneAndUpdate({ providerPaymentIntentId: pi }, { chargebackStatus: 'open' }) : null;
      if (payment) await holdEarning(payment.bookingId);
      logger.warn({ paymentIntent: pi }, 'Chargeback opened');
      return;
    }
    case 'charge.dispute.closed': {
      const pi = obj.payment_intent as string | undefined;
      if (pi) await Payment.updateOne({ providerPaymentIntentId: pi }, { chargebackStatus: String(obj.status) });
      return;
    }
    default:
      return;
  }
}

async function handleConnectEvent(event: ProviderEvent) {
  const obj = event.data.object as Obj;
  const accountId = event.account ?? (obj.object === 'account' ? obj.id : undefined);
  if (!accountId) return;
  if (event.type === 'account.updated' || event.type.startsWith('account.external_account.')) {
    await syncConnectedAccount(accountId);
  } else if (event.type.startsWith('payout.')) {
    await upsertPayoutFromProvider(accountId, obj as unknown as Parameters<typeof upsertPayoutFromProvider>[1]);
  }
}

function webhookHandler(secret: string | undefined, handle: (e: ProviderEvent) => Promise<unknown>) {
  return async (req: Request, res: Response) => {
    let event: ProviderEvent;
    try {
      if (payments.name === 'stripe') {
        if (!secret) throw new Error('Webhook secret not configured');
        event = payments.constructEvent(req.body as Buffer, String(req.headers['stripe-signature'] ?? ''), secret);
      } else {
        event = payments.constructEvent(req.body as Buffer, '', '');
      }
    } catch (err) {
      logger.warn({ err }, 'Rejected webhook');
      res.status(400).json({ success: false, error: { code: 'INVALID_SIGNATURE', message: 'Invalid signature' } });
      return;
    }

    // Idempotency: Stripe retries; process each event once.
    try {
      await WebhookEvent.create({ _id: event.id, type: event.type });
    } catch (err) {
      if ((err as { code?: number }).code === 11000) {
        res.json({ received: true, duplicate: true });
        return;
      }
      throw err;
    }

    try {
      await handle(event);
      res.json({ received: true });
    } catch (err) {
      logger.error({ err, type: event.type, id: event.id }, 'Webhook handling failed');
      await WebhookEvent.deleteOne({ _id: event.id }); // let Stripe retry
      res.status(500).json({ received: false });
    }
  };
}

/** Mounted before express.json(): Stripe signatures are computed over the raw body. */
export function webhookRouter() {
  const router = Router();
  const raw = express.raw({ type: 'application/json', limit: '1mb' });
  router.post('/stripe', raw, webhookHandler(env.STRIPE_WEBHOOK_SECRET, handlePlatformEvent));
  router.post('/stripe-connect', raw, webhookHandler(env.STRIPE_CONNECT_WEBHOOK_SECRET ?? env.STRIPE_WEBHOOK_SECRET, handleConnectEvent));
  return router;
}
