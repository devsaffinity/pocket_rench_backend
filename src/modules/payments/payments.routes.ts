import { z } from 'zod';
import { createRouter } from '../../core/router';
import { idParams, pageQuery } from '../../utils/validation';
import * as paymentsService from './payments.service';
import { renderReceiptPdf } from './receipt.pdf';

const r = createRouter('/payments', 'Payments');

r.get('/', {
  summary: 'Payment History (tabs: all / payments / refunds) + this month summary',
  auth: ['customer'],
  query: pageQuery.extend({ tab: z.enum(['all', 'payments', 'refunds']).default('all') }),
  handler: ({ user, query }) => paymentsService.listPayments(user.id, query.tab, query.page, query.limit),
});

r.get('/:id', {
  summary: 'Receipt',
  auth: ['customer'],
  params: idParams,
  handler: ({ user, params }) => paymentsService.getReceipt(user.id, params.id),
});

r.get('/:id/receipt.pdf', {
  summary: 'Download / share the receipt as PDF',
  auth: ['customer'],
  params: idParams,
  raw: true,
  handler: async ({ user, params, res }) => {
    const receipt = await paymentsService.getReceipt(user.id, params.id);
    const pdf = await renderReceiptPdf(receipt);
    res
      .status(200)
      .set({
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${receipt.receiptNo ?? 'receipt'}.pdf"`,
      })
      .send(pdf);
  },
});

const pm = createRouter('/payment-methods', 'Payments');

pm.get('/', {
  summary: 'Saved cards (Apple Pay is offered by the PaymentSheet on supported devices)',
  auth: ['customer'],
  handler: ({ user }) => paymentsService.listPaymentMethods(user.id),
});

pm.post('/setup-intent', {
  summary: 'Add a card: returns a SetupIntent for the Stripe SDK',
  auth: ['customer'],
  handler: ({ user }) => paymentsService.createSetupIntent(user.id),
});

pm.post('/:paymentMethodId/default', {
  summary: 'Make a card the default',
  auth: ['customer'],
  params: z.object({ paymentMethodId: z.string().min(3).max(100) }),
  handler: ({ user, params }) => paymentsService.setDefaultPaymentMethod(user.id, params.paymentMethodId),
});

pm.delete('/:paymentMethodId', {
  summary: 'Remove a card',
  auth: ['customer'],
  params: z.object({ paymentMethodId: z.string().min(3).max(100) }),
  handler: ({ user, params }) => paymentsService.removePaymentMethod(user.id, params.paymentMethodId),
});

export const paymentsRouter = r;
export const paymentMethodsRouter = pm;
