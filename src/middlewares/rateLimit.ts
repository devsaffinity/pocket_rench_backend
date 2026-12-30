import type { RequestHandler } from 'express';
import { rateLimit, type Options } from 'express-rate-limit';
import { RedisStore, type RedisReply } from 'rate-limit-redis';
import { isTest } from '../config/env';
import { getRedis } from '../config/redis';
import { ApiError } from '../utils/errors';

function make(prefix: string, windowMs: number, limit: number, extra: Partial<Options> = {}): RequestHandler {
  if (isTest) return (_req, _res, next) => next();
  const redis = getRedis();
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    ...(redis
      ? {
          store: new RedisStore({
            prefix: `rl:${prefix}:`,
            sendCommand: (command: string, ...args: string[]) =>
              redis.call(command, ...args) as Promise<RedisReply>,
          }),
        }
      : {}),
    handler: (_req, _res, next) => next(ApiError.tooMany()),
    ...extra,
  });
}

/** Whole API: 300 requests / minute / IP. */
export const globalLimiter = make('global', 60_000, 300);
/** Login, register, social sign-in: 20 / 15 minutes / IP. */
export const authLimiter = make('auth', 15 * 60_000, 20);
/** OTP and password reset emails/SMS: 5 / 15 minutes / IP. */
export const otpLimiter = make('otp', 15 * 60_000, 5);
