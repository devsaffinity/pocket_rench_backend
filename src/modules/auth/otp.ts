import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { Schema, model } from 'mongoose';
import { env, isProd, isTest } from '../../config/env';
import { emailTemplates, sendEmail } from '../../services/email';
import { sendSms } from '../../services/sms';
import { addMs, MINUTE } from '../../utils/dates';
import { ApiError } from '../../utils/errors';

export type OtpChannel = 'email' | 'phone';
export type OtpPurpose = 'verify_email' | 'verify_phone' | 'reset_password';

interface IOtp {
  target: string;
  purpose: OtpPurpose;
  codeHash: string;
  attempts: number;
  expiresAt: Date;
  lastSentAt: Date;
}

const otpSchema = new Schema<IOtp>({
  target: { type: String, required: true },
  purpose: { type: String, required: true },
  codeHash: { type: String, required: true },
  attempts: { type: Number, default: 0 },
  expiresAt: { type: Date, required: true },
  lastSentAt: { type: Date, required: true },
});
otpSchema.index({ target: 1, purpose: 1 }, { unique: true });
otpSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
const Otp = model<IOtp>('Otp', otpSchema);

const RESEND_COOLDOWN_MS = 60_000;
const MAX_ATTEMPTS = 5;

const hashCode = (target: string, code: string) =>
  createHmac('sha256', env.JWT_REFRESH_SECRET).update(`${target}:${code}`).digest('hex');

/** Codes are kept in memory only in tests, so tests can read them. */
const testCodes = new Map<string, string>();
export const lastOtpForTests = (target: string) => (isProd ? undefined : testCodes.get(target));

export async function issueOtp(target: string, purpose: OtpPurpose, channel: OtpChannel): Promise<void> {
  const existing = await Otp.findOne({ target, purpose }).lean();
  if (existing && Date.now() - existing.lastSentAt.getTime() < RESEND_COOLDOWN_MS) {
    const wait = Math.ceil((RESEND_COOLDOWN_MS - (Date.now() - existing.lastSentAt.getTime())) / 1000);
    throw new ApiError(429, 'OTP_COOLDOWN', `Please wait ${wait}s before requesting another code`, {
      retryAfterSec: wait,
    });
  }

  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const now = new Date();
  await Otp.updateOne(
    { target, purpose },
    {
      codeHash: hashCode(target, code),
      attempts: 0,
      expiresAt: addMs(now, env.OTP_TTL_MINUTES * MINUTE),
      lastSentAt: now,
    },
    { upsert: true },
  );
  if (isTest) {
    testCodes.set(target, code);
    return;
  }

  if (channel === 'phone') {
    await sendSms(target, `${code} is your Pocket Wrench verification code. It expires in ${env.OTP_TTL_MINUTES} minutes.`);
  } else {
    const tpl = emailTemplates.otp(code, purpose === 'reset_password' ? 'reset' : 'verify', env.OTP_TTL_MINUTES);
    await sendEmail({ to: target, ...tpl });
  }
}

export async function verifyOtp(target: string, purpose: OtpPurpose, code: string): Promise<void> {
  const otp = await Otp.findOne({ target, purpose });
  const invalid = ApiError.badRequest('The code is incorrect or has expired', 'OTP_INVALID');
  if (!otp || otp.expiresAt < new Date()) throw invalid;
  if (otp.attempts >= MAX_ATTEMPTS) {
    await otp.deleteOne();
    throw ApiError.badRequest('Too many wrong attempts. Please request a new code.', 'OTP_LOCKED');
  }
  const expected = Buffer.from(otp.codeHash, 'hex');
  const actual = Buffer.from(hashCode(target, code), 'hex');
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    otp.attempts += 1;
    await otp.save();
    throw invalid;
  }
  await otp.deleteOne();
}
