import { createRouter } from '../../core/router';
import { idParams, pageQuery } from '../../utils/validation';
import * as notifications from './notifications.service';

const r = createRouter('/notifications', 'Notifications');

r.get('/', {
  summary: 'Alerts list (newest first)',
  auth: true,
  query: pageQuery,
  handler: ({ user, query }) => notifications.listNotifications(user.id, query.page, query.limit),
});

r.get('/unread-count', {
  summary: 'Unread alerts count (bell badge)',
  auth: true,
  handler: async ({ user }) => ({ unread: await notifications.unreadCount(user.id) }),
});

r.post('/read-all', {
  summary: 'Mark all alerts as read',
  auth: true,
  handler: ({ user }) => notifications.markAllRead(user.id),
});

r.post('/:id/read', {
  summary: 'Mark one alert as read',
  auth: true,
  params: idParams,
  handler: ({ user, params }) => notifications.markRead(user.id, params.id),
});

export default r;
