import type { RequestHandler } from 'express';
import type { Role } from '../core/types';
import { verifyAccessToken } from '../modules/auth/tokens';
import { accountRestriction } from '../modules/users/restrictions';
import { User } from '../modules/users/user.model';
import { ApiError } from '../utils/errors';

export function bearerToken(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const [scheme, token] = header.split(' ');
  return scheme?.toLowerCase() === 'bearer' && token ? token : undefined;
}

/** Verifies the access token and that the account is still active. */
export function authenticate(opts: { optional?: boolean } = {}): RequestHandler {
  return async (req, _res, next) => {
    const token = bearerToken(req.headers.authorization);
    if (!token) {
      if (opts.optional) return next();
      return next(ApiError.unauthorized());
    }
    const payload = verifyAccessToken(token);
    if (!payload) {
      if (opts.optional) return next();
      return next(ApiError.unauthorized('Access token is invalid or expired', 'TOKEN_INVALID'));
    }
    const user = await User.findById(payload.sub).select('role status suspendedUntil').lean();
    if (!user || user.status === 'deleted') return next(ApiError.unauthorized('Account not found'));
    const restriction = await accountRestriction(user);
    if (restriction) return next(restriction);
    req.auth = { id: String(user._id), role: user.role };
    next();
  };
}

export function requireRole(...roles: Role[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.auth) return next(ApiError.unauthorized());
    if (!roles.includes(req.auth.role)) return next(ApiError.forbidden());
    next();
  };
}
