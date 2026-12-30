import type { Request } from 'express';
import { z } from 'zod';
import { createRouter } from '../../core/router';
import { authLimiter, otpLimiter } from '../../middlewares/rateLimit';
import { email, password, phone } from '../../utils/validation';
import { AUTH_PROVIDERS } from '../users/user.model';
import * as auth from './auth.service';

const r = createRouter('/auth', 'Auth');
const client = (req: Request) => ({ userAgent: req.headers['user-agent'], ip: req.ip });
const signupRole = z.enum(['customer', 'mechanic']).describe('"I\'m Looking for Help" = customer, "I\'m an Expert Mechanic" = mechanic');
const otpCode = z.string().regex(/^\d{6}$/, 'Enter the 6-digit code');

r.post('/register', {
  summary: 'Create account (email + password)',
  description: 'Returns tokens immediately and sends a 6-digit verification code to the phone (or email).',
  status: 201,
  middlewares: [authLimiter],
  body: z.object({
    role: signupRole,
    fullName: z.string().trim().min(2).max(100),
    email,
    phone: phone.optional(),
    password,
    acceptTerms: z.literal(true, { error: 'You must accept the Terms of Service and Privacy Policy' }),
  }),
  handler: ({ body, req }) => auth.register(body, client(req)),
});

r.post('/login', {
  summary: 'Sign in with email + password',
  middlewares: [authLimiter],
  body: z.object({ email, password: z.string().min(1), rememberMe: z.boolean().optional() }),
  handler: ({ body, req }) => auth.login(body, client(req)),
});

r.post('/social', {
  summary: 'Sign in / sign up with Google or Apple',
  description:
    'Send the ID token from the native SDK. For a brand-new user `role` is required; if missing the API ' +
    'returns ROLE_REQUIRED and the app should show the role picker and call again. Apple only sends the ' +
    'name on first sign-in, so pass `fullName` from the Apple SDK.',
  middlewares: [authLimiter],
  body: z.object({
    provider: z.enum(AUTH_PROVIDERS),
    idToken: z.string().min(10),
    role: signupRole.optional(),
    fullName: z.string().trim().max(100).optional(),
  }),
  handler: ({ body, req }) => auth.socialLogin(body, client(req)),
});

r.post('/refresh', {
  summary: 'Exchange a refresh token for new tokens (refresh tokens are single-use)',
  body: z.object({ refreshToken: z.string().min(10) }),
  handler: ({ body, req }) => auth.refresh(body.refreshToken, client(req)),
});

r.post('/logout', {
  summary: 'Sign out this device',
  auth: 'optional',
  body: z.object({ refreshToken: z.string().optional(), fcmToken: z.string().optional() }),
  handler: async ({ body, optionalUser }) => {
    await auth.logout(body.refreshToken, optionalUser?.id, body.fcmToken);
    return { loggedOut: true };
  },
});

r.post('/verify/send', {
  summary: 'Send (or resend) the account verification code',
  auth: true,
  middlewares: [otpLimiter],
  body: z.object({ channel: z.enum(['phone', 'email']) }),
  handler: ({ user, body }) => auth.sendVerificationCode(user.id, body.channel),
});

r.post('/verify/confirm', {
  summary: 'Confirm the 6-digit verification code',
  auth: true,
  body: z.object({ channel: z.enum(['phone', 'email']), code: otpCode }),
  handler: ({ user, body }) => auth.confirmVerificationCode(user.id, body.channel, body.code),
});

r.post('/forgot-password', {
  summary: 'Email a password reset code',
  middlewares: [otpLimiter],
  body: z.object({ email }),
  handler: ({ body }) => auth.forgotPassword(body.email),
});

r.post('/reset-password', {
  summary: 'Set a new password using the emailed code (signs out all devices)',
  middlewares: [authLimiter],
  body: z.object({ email, code: otpCode, newPassword: password }),
  handler: ({ body }) => auth.resetPassword(body),
});

r.post('/change-password', {
  summary: 'Update password (Settings → Change Password)',
  description: 'currentPassword is not required for social-only accounts setting a password for the first time.',
  auth: true,
  body: z.object({ currentPassword: z.string().optional(), newPassword: password }),
  handler: ({ user, body }) => auth.changePassword(user.id, body),
});

r.delete('/account', {
  summary: 'Delete my account',
  auth: true,
  body: z.object({ password: z.string().optional() }),
  handler: ({ user, body }) => auth.deleteAccount(user.id, body.password),
});

export default r;
