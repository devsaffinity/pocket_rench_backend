import { createHash, randomBytes } from 'node:crypto';
import type { Request, RequestHandler, Response } from 'express';
import { env, isProd } from '../../../config/env';
import type { AdminAuth } from '../../../core/types';
import { addDays, addHours, MINUTE } from '../../../utils/dates';
import { ApiError } from '../../../utils/errors';
import { AdminRole, AdminSession, AdminUser } from './admin.models';
import { ALL_PERMISSIONS, SUPER_ADMIN_ROLE_ID } from './permissions';

export const SESSION_COOKIE = 'pw_admin_session';

export const hashToken = (token: string) =>
  createHash('sha256').update(`${token}:${env.ADMIN_JWT_SECRET}`).digest('hex');

export const newToken = (bytes = 32) => randomBytes(bytes).toString('base64url');

export function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return undefined;
}

function cookieOptions(expires?: Date) {
  return {
    httpOnly: true,
    secure: isProd,
    sameSite: 'lax' as const,
    path: '/api/admin',
    ...(expires ? { expires } : {}),
  };
}

export const clientIp = (req: Request) => (req.ip ?? '').replace(/^::ffff:/, '');

/** Creates a session row and sets the cookie. Browser-session cookie unless "remember me". */
export async function startSession(req: Request, res: Response, adminId: string, rememberMe: boolean) {
  const token = newToken();
  const expiresAt = rememberMe
    ? addDays(new Date(), env.ADMIN_REMEMBER_ME_DAYS)
    : addHours(new Date(), env.ADMIN_SESSION_TTL_HOURS);
  await AdminSession.create({
    adminId,
    refreshTokenHash: hashToken(token),
    persistent: rememberMe,
    expiresAt,
    userAgent: req.headers['user-agent']?.slice(0, 300),
    ip: clientIp(req),
  });
  res.cookie(SESSION_COOKIE, token, cookieOptions(rememberMe ? expiresAt : undefined));
  await AdminUser.updateOne({ _id: adminId }, { lastLoginAt: new Date(), failedLoginAttempts: 0, lockedUntil: null });
}

export function clearSessionCookie(res: Response) {
  res.clearCookie(SESSION_COOKIE, cookieOptions());
}

export async function revokeAdminSessions(adminId: string, exceptSessionId?: string) {
  const filter: Record<string, unknown> = { adminId, revokedAt: null };
  if (exceptSessionId) filter._id = { $ne: exceptSessionId };
  const res = await AdminSession.updateMany(filter, { revokedAt: new Date() });
  return res.modifiedCount;
}

export async function permissionsForRole(roleId: string): Promise<string[]> {
  if (roleId === SUPER_ADMIN_ROLE_ID) return [...ALL_PERMISSIONS];
  const role = await AdminRole.findById(roleId).lean();
  return role?.permissions ?? [];
}

/** Resolves the cookie session to an active admin; slides lastActiveAt at most once a minute. */
export async function resolveSession(req: Request): Promise<AdminAuth | null> {
  const token = readCookie(req, SESSION_COOKIE);
  if (!token) return null;
  const session = await AdminSession.findOne({ refreshTokenHash: hashToken(token), revokedAt: null }).lean();
  if (!session || session.expiresAt < new Date()) return null;
  const admin = await AdminUser.findById(session.adminId).lean();
  if (!admin || admin.status !== 'active') return null;
  if (Date.now() - new Date(session.lastActiveAt).getTime() > MINUTE) {
    await AdminSession.updateOne({ _id: session._id }, { lastActiveAt: new Date(), ip: clientIp(req) });
  }
  return {
    id: String(admin._id),
    name: admin.name,
    email: admin.email,
    roleId: admin.roleId,
    permissions: await permissionsForRole(admin.roleId),
    sessionId: String(session._id),
  };
}

export const requireAdmin: RequestHandler = async (req, _res, next) => {
  const admin = await resolveSession(req);
  if (!admin) return next(ApiError.unauthorized('Your admin session has expired. Please sign in again.', 'SESSION_EXPIRED'));
  req.admin = admin;
  next();
};

/** Passes when the admin holds any of the given permissions. */
export function requirePermission(...keys: string[]): RequestHandler {
  return (req, _res, next) => {
    const perms = req.admin?.permissions ?? [];
    if (keys.length === 0 || keys.some((k) => perms.includes(k))) return next();
    next(ApiError.forbidden('You do not have permission to do this.', 'FORBIDDEN'));
  };
}

export const hasPermission = (req: Request, key: string) => Boolean(req.admin?.permissions.includes(key));
