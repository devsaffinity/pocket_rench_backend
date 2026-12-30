import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { env } from '../../config/env';
import { emailTemplates, sendEmail } from '../../services/email';
import { addHours, MINUTE } from '../../utils/dates';
import { ApiError } from '../../utils/errors';
import { email } from '../../utils/validation';
import { AdminChallenge, AdminRole, AdminSession, AdminUser } from './core/admin.models';
import { createAdminRouter } from './core/admin-router';
import { serializeAdmin, serializeSession } from './core/admin.serializers';
import { recordAudit } from './core/audit';
import {
  clearSessionCookie,
  hashToken,
  newToken,
  readCookie,
  resolveSession,
  revokeAdminSessions,
  SESSION_COOKIE,
  startSession,
} from './core/session';
import { generateBackupCodes, generateTotpSecret, otpauthUri, verifyTotp } from './core/totp';

const BCRYPT_ROUNDS = 12;
const MAX_ATTEMPTS = 5;
const LOCK_MINUTES = 15;
const CHALLENGE_MINUTES = 5;
let DUMMY_HASH: string | undefined;

const adminPassword = z
  .string()
  .min(10, 'Use at least 10 characters')
  .max(128)
  .regex(/[A-Za-z]/, 'Include a letter')
  .regex(/\d/, 'Include a number');

const invalidCredentials = () => new ApiError(401, 'INVALID_CREDENTIALS', 'Invalid email address or password.');

async function registerFailure(adminId: string) {
  const admin = await AdminUser.findByIdAndUpdate(adminId, { $inc: { failedLoginAttempts: 1 } }, { returnDocument: 'after' });
  if (admin && admin.failedLoginAttempts >= MAX_ATTEMPTS) {
    admin.lockedUntil = new Date(Date.now() + LOCK_MINUTES * MINUTE);
    admin.failedLoginAttempts = 0;
    await admin.save();
  }
}

const lockedError = (until: Date) =>
  new ApiError(423, 'ACCOUNT_LOCKED', `Too many failed attempts. Try again after ${until.toISOString()}.`, {
    lockedUntil: until.toISOString(),
  });

async function beginTwoFactorSetup(adminId: string) {
  const admin = await AdminUser.findById(adminId);
  if (!admin) throw ApiError.notFound('Admin account not found.', 'ADMIN_NOT_FOUND');
  const secret = generateTotpSecret();
  const backupCodes = generateBackupCodes();
  admin.pendingTwoFactorSecret = secret;
  admin.pendingBackupCodeHashes = backupCodes.map((c) => hashToken(c.toUpperCase()));
  await admin.save();
  return { secret, otpauthUri: otpauthUri(secret, admin.email), backupCodes };
}

const r = createAdminRouter('/auth');

r.get('/me', {
  handler: async ({ admin }) => serializeAdmin((await AdminUser.findById(admin.id).lean())!),
});

r.post('/refresh', {
  public: true,
  handler: async ({ req }) => {
    const admin = await resolveSession(req);
    if (!admin) throw ApiError.unauthorized('Your admin session has expired. Please sign in again.', 'SESSION_EXPIRED');
    return { ok: true };
  },
});

r.post('/logout', {
  public: true,
  handler: async ({ req, res }) => {
    const token = readCookie(req, SESSION_COOKIE);
    if (token) await AdminSession.updateOne({ refreshTokenHash: hashToken(token) }, { revokedAt: new Date() });
    clearSessionCookie(res);
    return { ok: true };
  },
});

r.post('/login', {
  public: true,
  body: z.object({ email, password: z.string().min(1).max(200), rememberMe: z.boolean().optional().default(false) }),
  handler: async ({ req, res, body }) => {
    const admin = await AdminUser.findOne({ email: body.email }).select('+passwordHash');
    if (!admin || admin.status !== 'active' || !admin.passwordHash) {
      // Same cost as a real check, so response time does not reveal which emails exist.
      await bcrypt.compare(body.password, (DUMMY_HASH ??= await bcrypt.hash('not-a-real-password', BCRYPT_ROUNDS)));
      throw invalidCredentials();
    }
    if (admin.lockedUntil && admin.lockedUntil > new Date()) throw lockedError(admin.lockedUntil);
    if (!(await bcrypt.compare(body.password, admin.passwordHash))) {
      await registerFailure(String(admin._id));
      const fresh = await AdminUser.findById(admin._id).lean();
      if (fresh?.lockedUntil && fresh.lockedUntil > new Date()) throw lockedError(fresh.lockedUntil);
      throw invalidCredentials();
    }

    if (admin.twoFactorEnabled) {
      const challengeToken = newToken();
      await AdminChallenge.create({
        tokenHash: hashToken(challengeToken),
        adminId: admin._id,
        rememberMe: body.rememberMe,
        expiresAt: new Date(Date.now() + CHALLENGE_MINUTES * MINUTE),
      });
      return { requiresTwoFactor: true, challengeToken, email: admin.email };
    }

    await startSession(req, res, String(admin._id), body.rememberMe);
    return { requiresTwoFactor: false, admin: await serializeAdmin((await AdminUser.findById(admin._id).lean())!) };
  },
});

r.post('/2fa/verify', {
  public: true,
  body: z.object({
    challengeToken: z.string().min(10).max(200),
    code: z.string().trim().min(6).max(40),
    useBackupCode: z.boolean().optional(),
  }),
  handler: async ({ req, res, body }) => {
    const challenge = await AdminChallenge.findOne({ tokenHash: hashToken(body.challengeToken) });
    if (!challenge || challenge.expiresAt < new Date())
      throw new ApiError(401, 'CHALLENGE_EXPIRED', 'Your verification session expired. Please sign in again.');
    const admin = await AdminUser.findById(challenge.adminId).select('+twoFactorSecret +backupCodeHashes');
    if (!admin || admin.status !== 'active' || !admin.twoFactorSecret)
      throw new ApiError(401, 'SESSION_INVALID', 'Admin account not found.');

    let ok = false;
    if (body.useBackupCode) {
      const h = hashToken(body.code.toUpperCase());
      const idx = admin.backupCodeHashes.indexOf(h);
      if (idx !== -1) {
        admin.backupCodeHashes.splice(idx, 1);
        await admin.save();
        ok = true;
      }
    } else ok = verifyTotp(admin.twoFactorSecret, body.code);

    if (!ok) {
      challenge.attempts += 1;
      if (challenge.attempts >= MAX_ATTEMPTS) await challenge.deleteOne();
      else await challenge.save();
      throw new ApiError(
        401,
        body.useBackupCode ? 'INVALID_BACKUP_CODE' : 'INVALID_OTP',
        body.useBackupCode ? 'Invalid or already used backup code.' : 'Invalid 6-digit authentication code.',
      );
    }
    await challenge.deleteOne();
    await startSession(req, res, String(admin._id), challenge.rememberMe);
    return serializeAdmin((await AdminUser.findById(admin._id).lean())!);
  },
});

r.post('/forgot-password', {
  public: true,
  body: z.object({ email }),
  handler: async ({ body }) => {
    const admin = await AdminUser.findOne({ email: body.email, status: 'active' });
    if (admin) {
      const token = newToken();
      admin.resetTokenHash = hashToken(token);
      admin.resetExpiresAt = addHours(new Date(), 1);
      await admin.save();
      const url = `${env.ADMIN_APP_URL}/reset-password?token=${encodeURIComponent(token)}`;
      await sendEmail({ to: admin.email, ...emailTemplates.adminLink('reset', url) });
    }
    return { ok: true }; // Never reveal whether the email exists.
  },
});

r.post('/reset-password', {
  public: true,
  body: z.object({ token: z.string().min(10).max(200), password: adminPassword }),
  handler: async ({ req, body }) => {
    const admin = await AdminUser.findOne({ resetTokenHash: hashToken(body.token), status: 'active' });
    if (!admin || !admin.resetExpiresAt || admin.resetExpiresAt < new Date())
      throw ApiError.badRequest('Reset link is invalid or expired.', 'INVALID_TOKEN');
    admin.passwordHash = await bcrypt.hash(body.password, BCRYPT_ROUNDS);
    admin.resetTokenHash = null;
    admin.resetExpiresAt = null;
    admin.failedLoginAttempts = 0;
    admin.lockedUntil = null;
    await admin.save();
    await revokeAdminSessions(String(admin._id));
    req.admin = { id: String(admin._id), name: admin.name, email: admin.email, roleId: admin.roleId, permissions: [], sessionId: '' };
    await recordAudit(req, {
      action: 'admin.password_reset',
      targetType: 'admin',
      targetId: String(admin._id),
      targetLabel: admin.email,
    });
    return { ok: true };
  },
});

async function findInvite(token: string) {
  const admin = await AdminUser.findOne({ inviteTokenHash: hashToken(token), status: 'invited' });
  if (!admin || !admin.inviteExpiresAt || admin.inviteExpiresAt < new Date())
    throw ApiError.notFound('This invitation link is invalid, expired or revoked.', 'INVITE_NOT_FOUND');
  return admin;
}

r.get('/invite-preview', {
  public: true,
  query: z.object({ token: z.string().min(10).max(200) }),
  handler: async ({ query }) => {
    const admin = await findInvite(query.token);
    const role = await AdminRole.findById(admin.roleId).lean();
    const inviter = admin.invitedBy ? await AdminUser.findById(admin.invitedBy).lean() : null;
    return { email: admin.email, roleName: role?.name ?? 'Admin', inviterName: inviter?.name ?? null };
  },
});

r.post('/accept-invite', {
  public: true,
  body: z.object({ token: z.string().min(10).max(200), name: z.string().trim().min(2).max(100), password: adminPassword }),
  handler: async ({ req, res, body }) => {
    const admin = await findInvite(body.token);
    admin.name = body.name;
    admin.passwordHash = await bcrypt.hash(body.password, BCRYPT_ROUNDS);
    admin.status = 'active';
    admin.inviteTokenHash = null;
    admin.inviteExpiresAt = null;
    await admin.save();
    await startSession(req, res, String(admin._id), false);
    req.admin = { id: String(admin._id), name: admin.name, email: admin.email, roleId: admin.roleId, permissions: [], sessionId: '' };
    await recordAudit(req, {
      action: 'admin.invite_accepted',
      targetType: 'admin',
      targetId: String(admin._id),
      targetLabel: admin.email,
    });
    // Two-factor is set up afterwards from the profile page.
    return { setupToken: '', twoFactor: { secret: '', otpauthUri: '', backupCodes: [] } };
  },
});

/** Starts (or restarts) authenticator setup; the old authenticator keeps working until confirmed. */
r.get('/2fa/setup', { handler: async ({ admin }) => beginTwoFactorSetup(admin.id) });
r.post('/2fa/reset', {
  handler: async ({ req, admin }) => {
    const payload = await beginTwoFactorSetup(admin.id);
    await recordAudit(req, {
      action: 'admin.2fa_setup_started',
      targetType: 'admin',
      targetId: admin.id,
      targetLabel: admin.email,
    });
    return payload;
  },
});

r.post('/2fa/setup', {
  body: z.object({ setupToken: z.string().optional(), code: z.string().trim().min(6).max(10) }),
  handler: async ({ req, admin, body }) => {
    const doc = await AdminUser.findById(admin.id).select('+pendingTwoFactorSecret +pendingBackupCodeHashes');
    if (!doc?.pendingTwoFactorSecret)
      throw ApiError.badRequest('Start two-factor setup first.', 'SETUP_NOT_STARTED');
    if (!verifyTotp(doc.pendingTwoFactorSecret, body.code))
      throw ApiError.badRequest('Invalid 6-digit verification code.', 'INVALID_OTP');
    doc.twoFactorSecret = doc.pendingTwoFactorSecret;
    doc.backupCodeHashes = doc.pendingBackupCodeHashes;
    doc.pendingTwoFactorSecret = undefined;
    doc.pendingBackupCodeHashes = [];
    doc.twoFactorEnabled = true;
    await doc.save();
    await recordAudit(req, {
      action: 'admin.2fa_enabled',
      targetType: 'admin',
      targetId: admin.id,
      targetLabel: admin.email,
    });
    return serializeAdmin((await AdminUser.findById(admin.id).lean())!);
  },
});

r.patch('/profile', {
  body: z.object({
    name: z.string().trim().min(2).max(100),
    avatarUrl: z.string().url().max(1000).nullable().optional(),
  }),
  handler: async ({ admin, body }) => {
    const doc = await AdminUser.findByIdAndUpdate(
      admin.id,
      { name: body.name, ...(body.avatarUrl !== undefined ? { avatarUrl: body.avatarUrl } : {}) },
      { returnDocument: 'after' },
    ).lean();
    return serializeAdmin(doc!);
  },
});

r.post('/change-password', {
  body: z.object({ currentPassword: z.string().min(1).max(200), newPassword: adminPassword }),
  handler: async ({ req, admin, body }) => {
    const doc = await AdminUser.findById(admin.id).select('+passwordHash');
    if (!doc?.passwordHash || !(await bcrypt.compare(body.currentPassword, doc.passwordHash)))
      throw ApiError.badRequest('Current password is incorrect.', 'WRONG_PASSWORD');
    doc.passwordHash = await bcrypt.hash(body.newPassword, BCRYPT_ROUNDS);
    await doc.save();
    await revokeAdminSessions(admin.id, admin.sessionId);
    await recordAudit(req, {
      action: 'admin.password_changed',
      targetType: 'admin',
      targetId: admin.id,
      targetLabel: admin.email,
    });
    return { ok: true };
  },
});

async function activeSessions(adminId: string, currentSessionId?: string) {
  const rows = await AdminSession.find({ adminId, revokedAt: null, expiresAt: { $gt: new Date() } })
    .sort({ lastActiveAt: -1 })
    .lean();
  return rows.map((s) => serializeSession(s, currentSessionId));
}

r.get('/sessions', { handler: ({ admin }) => activeSessions(admin.id, admin.sessionId) });

r.post('/sessions/revoke-others', {
  handler: async ({ admin }) => {
    await revokeAdminSessions(admin.id, admin.sessionId);
    return activeSessions(admin.id, admin.sessionId);
  },
});

export default r;
export { activeSessions };
