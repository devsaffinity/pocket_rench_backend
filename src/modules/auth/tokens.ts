import { createHash, randomBytes, randomUUID } from 'node:crypto';
import jwt, { type SignOptions } from 'jsonwebtoken';
import { Schema, Types, model } from 'mongoose';
import { env } from '../../config/env';
import type { AuthUser, Role } from '../../core/types';
import { addDays } from '../../utils/dates';
import { ApiError } from '../../utils/errors';

// ─── Access tokens (stateless JWT) ─────────────────────────────

interface AccessPayload {
  sub: string;
  role: Role;
}

export function signAccessToken(user: AuthUser) {
  const token = jwt.sign({ role: user.role }, env.JWT_ACCESS_SECRET, {
    subject: user.id,
    expiresIn: env.ACCESS_TOKEN_TTL as SignOptions['expiresIn'],
    issuer: 'pocketwrench',
  });
  const decoded = jwt.decode(token) as { exp: number; iat: number };
  return { token, expiresIn: decoded.exp - decoded.iat };
}

export function verifyAccessToken(token: string): AccessPayload | null {
  try {
    const payload = jwt.verify(token, env.JWT_ACCESS_SECRET, { issuer: 'pocketwrench' }) as jwt.JwtPayload;
    if (!payload.sub || !payload.role) return null;
    return { sub: payload.sub, role: payload.role as Role };
  } catch {
    return null;
  }
}

// ─── Refresh tokens (opaque, stored hashed, rotated on every use) ───

interface ISession {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  tokenHash: string;
  /** All tokens descended from one login share a family; reuse of an old token revokes the family. */
  family: string;
  persistent: boolean;
  expiresAt: Date;
  revokedAt?: Date;
  userAgent?: string;
  ip?: string;
}

const sessionSchema = new Schema<ISession>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    tokenHash: { type: String, required: true, unique: true },
    family: { type: String, required: true, index: true },
    persistent: { type: Boolean, default: true },
    expiresAt: { type: Date, required: true },
    revokedAt: Date,
    userAgent: String,
    ip: String,
  },
  { timestamps: true },
);
sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const Session = model<ISession>('Session', sessionSchema);

const hash = (token: string) => createHash('sha256').update(token + env.JWT_REFRESH_SECRET).digest('hex');

export interface ClientInfo {
  userAgent?: string;
  ip?: string;
}

export async function issueTokens(user: AuthUser, opts: { persistent?: boolean; family?: string } & ClientInfo = {}) {
  const persistent = opts.persistent ?? true;
  const refreshToken = randomBytes(48).toString('base64url');
  const days = persistent ? env.REFRESH_TOKEN_TTL_DAYS : env.REFRESH_TOKEN_SHORT_TTL_DAYS;
  const expiresAt = addDays(new Date(), days);
  await Session.create({
    userId: user.id,
    tokenHash: hash(refreshToken),
    family: opts.family ?? randomUUID(),
    persistent,
    expiresAt,
    userAgent: opts.userAgent?.slice(0, 300),
    ip: opts.ip,
  });
  const access = signAccessToken(user);
  return {
    accessToken: access.token,
    accessTokenExpiresIn: access.expiresIn,
    refreshToken,
    refreshTokenExpiresAt: expiresAt.toISOString(),
  };
}

export async function rotateRefreshToken(refreshToken: string, client: ClientInfo) {
  const session = await Session.findOne({ tokenHash: hash(refreshToken) });
  if (!session || session.expiresAt < new Date())
    throw ApiError.unauthorized('Session expired, please sign in again', 'REFRESH_INVALID');

  if (session.revokedAt) {
    // A refresh token was used twice: likely stolen. Kill every session in this family.
    await Session.updateMany({ family: session.family, revokedAt: null }, { revokedAt: new Date() });
    throw ApiError.unauthorized('Session expired, please sign in again', 'REFRESH_REUSED');
  }

  const revoked = await Session.findOneAndUpdate(
    { _id: session._id, revokedAt: null },
    { revokedAt: new Date() },
  );
  if (!revoked) throw ApiError.unauthorized('Session expired, please sign in again', 'REFRESH_INVALID');
  return { userId: String(session.userId), family: session.family, persistent: session.persistent };
}

export async function revokeRefreshToken(refreshToken: string) {
  await Session.updateOne({ tokenHash: hash(refreshToken), revokedAt: null }, { revokedAt: new Date() });
}

export async function revokeAllSessions(userId: string | Types.ObjectId) {
  await Session.updateMany({ userId, revokedAt: null }, { revokedAt: new Date() });
}
