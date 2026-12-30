import { z } from 'zod';
import { createRouter } from '../../core/router';
import { email, objectId, phone } from '../../utils/validation';
import { NOTIFICATION_PREF_KEYS } from './user.model';
import * as users from './users.service';

const r = createRouter('/users', 'Users');

r.get('/me', {
  summary: 'My account (mechanics also get verification/onboarding status)',
  auth: true,
  handler: async ({ user }) => users.serializeMe(await users.getUserOrThrow(user.id)),
});

r.patch('/me', {
  summary: 'Edit profile (name, date of birth, email, phone, city, photo)',
  description:
    'Changing email or phone marks it unverified; call POST /auth/verify/send afterwards. ' +
    'For the photo, upload with purpose=avatar and pass the mediaId (null removes it).',
  auth: true,
  body: z.object({
    fullName: z.string().trim().min(2).max(100).optional(),
    email: email.optional(),
    phone: phone.optional(),
    dateOfBirth: z.iso.date().nullable().optional(),
    cityId: objectId.optional(),
    avatarMediaId: objectId.nullable().optional(),
  }),
  handler: ({ user, body }) => users.updateMe(user.id, body),
});

r.post('/me/onboarding', {
  summary: 'Customer onboarding: profile photo + city',
  auth: ['customer'],
  body: z.object({ cityId: objectId, avatarMediaId: objectId.optional() }),
  handler: ({ user, body }) => users.completeCustomerOnboarding(user.id, body),
});

r.put('/me/devices', {
  summary: 'Register this device for push notifications (FCM token)',
  auth: true,
  body: z.object({ token: z.string().min(10).max(4096), platform: z.enum(['ios', 'android']).optional() }),
  handler: async ({ user, body }) => {
    await users.registerDevice(user.id, body.token, body.platform);
    return { registered: true };
  },
});

r.delete('/me/devices', {
  summary: 'Stop push notifications on this device',
  auth: true,
  body: z.object({ token: z.string().min(10) }),
  handler: async ({ user, body }) => {
    await users.unregisterDevice(user.id, body.token);
    return { removed: true };
  },
});

r.get('/me/notification-preferences', {
  summary: 'Notification preferences',
  auth: true,
  handler: ({ user }) => users.getNotificationPrefs(user.id),
});

r.patch('/me/notification-preferences', {
  summary: 'Update notification preferences',
  auth: true,
  body: z.object(Object.fromEntries(NOTIFICATION_PREF_KEYS.map((k) => [k, z.boolean().optional()]))).partial(),
  handler: ({ user, body }) => users.updateNotificationPrefs(user.id, body as Record<string, boolean>),
});

export default r;
