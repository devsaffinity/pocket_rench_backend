import { z } from 'zod';
import { createRouter } from '../../core/router';
import { idParams, objectId, pageQuery } from '../../utils/validation';
import { URGENCY_LEVELS } from './request.model';
import * as requests from './requests.service';

const r = createRouter('/requests', 'Support requests');
const year = new Date().getUTCFullYear();

const requestBody = z.object({
  title: z.string().trim().min(3).max(120),
  category: z.string().min(1).describe('Specialty slug (engine, electrical, …)'),
  vehicle: z.object({
    make: z.string().min(1).describe('Brand slug (ford, toyota, …)'),
    model: z.string().trim().min(1).max(60),
    year: z.number().int().min(1950).max(year + 1),
    engine: z.string().trim().max(60).optional(),
  }),
  urgency: z.enum(URGENCY_LEVELS).default('normal'),
  description: z.string().trim().min(10).max(2000),
  attachmentMediaIds: z.array(objectId).max(10).optional().describe('Upload first with purpose=request_attachment'),
});

r.get('/', {
  summary: 'My requests (tabs: all / active / resolved)',
  auth: ['customer'],
  query: pageQuery.extend({ tab: z.enum(['all', 'active', 'resolved']).default('all') }),
  handler: ({ user, query }) => requests.listMyRequests(user.id, query.tab, query.page, query.limit),
});

r.post('/', {
  summary: 'Create a support request',
  auth: ['customer'],
  status: 201,
  body: requestBody,
  handler: ({ user, body }) => requests.createRequest(user.id, body),
});

r.get('/:id', {
  summary: 'Request details (owner, or a mechanic it was sent to)',
  auth: true,
  params: idParams,
  handler: ({ user, params }) => requests.getRequestForViewer(user, params.id),
});

r.patch('/:id', {
  summary: 'Edit a request (pass the full attachmentMediaIds list to change attachments)',
  auth: ['customer'],
  params: idParams,
  body: requestBody.partial(),
  handler: ({ user, params, body }) => requests.updateRequest(user.id, params.id, body),
});

r.delete('/:id', {
  summary: 'Cancel a request that no mechanic is working on',
  auth: ['customer'],
  params: idParams,
  handler: ({ user, params }) => requests.cancelRequest(user.id, params.id),
});

r.post('/:id/resolve', {
  summary: 'Mark the request as resolved',
  auth: ['customer'],
  params: idParams,
  handler: ({ user, params }) => requests.resolveRequest(user.id, params.id),
});

r.get('/:id/media', {
  summary: 'Gallery: request attachments + files shared in chat about it',
  auth: true,
  params: idParams,
  handler: ({ user, params }) => requests.listRequestMedia(user, params.id),
});

export default r;
