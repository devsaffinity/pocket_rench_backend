import { z } from 'zod';
import { createRouter } from '../../core/router';
import { cents, idParams, objectId, pageQuery } from '../../utils/validation';
import { REFUND_REASONS } from './refund.model';
import * as refunds from './refunds.service';

const r = createRouter('/refunds', 'Refunds & disputes');

r.post('/', {
  summary: 'Request a refund ("What went wrong?")',
  auth: ['customer'],
  status: 201,
  body: z
    .object({
      bookingId: objectId,
      reason: z.enum(REFUND_REASONS),
      amountType: z.enum(['full', 'partial']),
      amountCents: cents.optional().describe('Required for partial refunds'),
      details: z.string().trim().min(10).max(500),
      evidenceMediaIds: z.array(objectId).max(10).optional().describe('Upload with purpose=refund_evidence'),
    })
    .refine((b) => b.amountType === 'full' || b.amountCents, { message: 'amountCents is required for partial refunds', path: ['amountCents'] }),
  handler: ({ user, body }) => refunds.createRefundCase(user.id, body),
});

r.get('/', {
  summary: 'My refund requests (customer) / refund requests against me (mechanic)',
  auth: true,
  query: pageQuery,
  handler: ({ user, query }) => refunds.listRefundCases(user, query.page, query.limit),
});

r.get('/:id', {
  summary: 'Refund request with progress steps',
  auth: true,
  params: idParams,
  handler: ({ user, params }) => refunds.getRefundCase(user, params.id),
});

r.post('/:id/information', {
  summary: 'Customer adds more information / evidence',
  auth: ['customer'],
  params: idParams,
  body: z.object({ message: z.string().trim().max(500).optional(), evidenceMediaIds: z.array(objectId).max(10).optional() }),
  handler: ({ user, params, body }) => refunds.addInformation(user.id, params.id, body),
});

r.post('/:id/cancel', {
  summary: 'Customer withdraws the refund request',
  auth: ['customer'],
  params: idParams,
  handler: ({ user, params }) => refunds.cancelRefundCase(user.id, params.id),
});

r.post('/:id/respond', {
  summary: "Mechanic's side of the story",
  auth: ['mechanic'],
  params: idParams,
  body: z.object({ message: z.string().trim().min(5).max(1000), evidenceMediaIds: z.array(objectId).max(10).optional() }),
  handler: ({ user, params, body }) => refunds.mechanicRespond(user.id, params.id, body),
});

export default r;
