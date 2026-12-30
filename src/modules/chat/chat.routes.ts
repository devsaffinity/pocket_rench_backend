import { z } from 'zod';
import { createRouter } from '../../core/router';
import { idParams, objectId, pageQuery } from '../../utils/validation';
import * as chat from './chat.service';

const r = createRouter('/conversations', 'Messages');

r.get('/', {
  summary: 'Conversations list (search by name or request title)',
  auth: true,
  query: pageQuery.extend({ q: z.string().max(100).optional() }),
  handler: ({ user, query }) => chat.listConversations(user, query),
});

r.get('/unread-count', {
  summary: 'Number of conversations with unread messages (tab badge)',
  auth: true,
  handler: async ({ user }) => ({ unread: await chat.unreadConversationsCount(user) }),
});

r.get('/:id', {
  summary: 'Conversation header: other person, linked support request, booking status',
  auth: true,
  params: idParams,
  handler: ({ user, params }) => chat.getConversation(user.id, params.id),
});

r.get('/:id/messages', {
  summary: 'Messages, newest first (pass `before` for older pages)',
  auth: true,
  params: idParams,
  query: z.object({ before: objectId.optional(), limit: z.coerce.number().int().min(1).max(100).default(30) }),
  handler: ({ user, params, query }) => chat.listMessages(user.id, params.id, query),
});

r.post('/:id/messages', {
  summary: 'Send a message: text, or a photo / video / voice note / document',
  description:
    'For attachments upload first with purpose=chat, then send type=image|video|audio|document with the mediaId. ' +
    'Pass a unique clientId so retries never create duplicates. Also available over the socket (message:send).',
  auth: true,
  status: 201,
  params: idParams,
  body: z.object({
    type: z.enum(['text', 'image', 'video', 'audio', 'document']),
    text: z.string().max(4000).optional(),
    mediaId: objectId.optional(),
    clientId: z.string().max(64).optional(),
  }),
  handler: ({ user, params, body }) => chat.sendMessage(user.id, params.id, body),
});

r.post('/:id/read', {
  summary: 'Mark the conversation as read',
  auth: true,
  params: idParams,
  handler: ({ user, params }) => chat.markConversationRead(user.id, params.id),
});

r.get('/:id/media', {
  summary: 'Gallery of all files shared in the conversation',
  auth: true,
  params: idParams,
  handler: ({ user, params }) => chat.listConversationMedia(user.id, params.id),
});

export default r;
