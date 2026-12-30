import bcrypt from 'bcryptjs';
import type { Role } from '../../core/types';
import { ApiError } from '../../utils/errors';
import { Booking } from '../bookings/booking.model';
import { refreshMechanicListing } from '../mechanics/listing';
import { MechanicProfile } from '../mechanics/mechanic.model';
import { User, type AuthProvider, type UserDoc } from '../users/user.model';
import { accountRestriction } from '../users/restrictions';
import { getUserOrThrow, serializeMe } from '../users/users.service';
import { issueOtp, verifyOtp, type OtpChannel } from './otp';
import { socialVerifiers } from './social';
import { issueTokens, revokeAllSessions, revokeRefreshToken, rotateRefreshToken, type ClientInfo } from './tokens';

const BCRYPT_ROUNDS = 12;
type SignupRole = Exclude<Role, 'admin'>;

async function authResponse(user: UserDoc, client: ClientInfo, persistent = true, family?: string) {
  const tokens = await issueTokens({ id: String(user._id), role: user.role }, { ...client, persistent, family });
  return { user: await serializeMe(user), tokens };
}

async function createProfileIfMechanic(user: UserDoc) {
  if (user.role === 'mechanic') {
    await MechanicProfile.create({ userId: user._id, displayName: user.fullName });
  }
}

const maskEmail = (email: string) => email.replace(/^(.)(.*)(@.*)$/, (_m, a, b, c) => a + '*'.repeat(b.length) + c);
const maskPhone = (phone: string) => phone.slice(0, -4).replace(/\d/g, '•') + phone.slice(-4);

export async function register(
  input: { role: SignupRole; fullName: string; email: string; phone?: string; password: string },
  client: ClientInfo,
) {
  if (await User.exists({ email: input.email }))
    throw ApiError.conflict('An account with this email already exists', 'EMAIL_TAKEN');
  if (input.phone && (await User.exists({ phone: input.phone })))
    throw ApiError.conflict('An account with this phone number already exists', 'PHONE_TAKEN');

  const user = await User.create({
    role: input.role,
    fullName: input.fullName,
    email: input.email,
    phone: input.phone,
    passwordHash: await bcrypt.hash(input.password, BCRYPT_ROUNDS),
    termsAcceptedAt: new Date(),
  });
  await createProfileIfMechanic(user);

  // "Verify your account": code goes to the phone when given, otherwise to the email.
  const channel: OtpChannel = input.phone ? 'phone' : 'email';
  const target = input.phone ?? input.email;
  await issueOtp(target, channel === 'phone' ? 'verify_phone' : 'verify_email', channel).catch(() => undefined);

  return {
    ...(await authResponse(user, client)),
    verification: { channel, sentTo: channel === 'phone' ? maskPhone(target) : maskEmail(target) },
  };
}

export async function login(input: { email: string; password: string; rememberMe?: boolean }, client: ClientInfo) {
  const user = await User.findOne({ email: input.email }).select('+passwordHash');
  const invalid = ApiError.unauthorized('Incorrect email or password', 'INVALID_CREDENTIALS');
  if (!user || user.status === 'deleted') throw invalid;
  if (!user.passwordHash) {
    const providers = user.authProviders.map((p) => p.provider).join(' or ');
    throw ApiError.unauthorized(
      `This account uses ${providers || 'social'} sign-in. Use that button or reset your password.`,
      'USE_SOCIAL_LOGIN',
    );
  }
  if (!(await bcrypt.compare(input.password, user.passwordHash))) throw invalid;
  const restriction = await accountRestriction(user);
  if (restriction) throw restriction;
  if (user.status === 'suspended') user.status = 'active';

  user.lastLoginAt = new Date();
  await user.save();
  return authResponse(user, client, input.rememberMe ?? true);
}

export async function socialLogin(
  input: { provider: AuthProvider; idToken: string; role?: SignupRole; fullName?: string },
  client: ClientInfo,
) {
  const profile = await socialVerifiers[input.provider](input.idToken);

  let user = await User.findOne({
    authProviders: { $elemMatch: { provider: profile.provider, providerId: profile.providerId } },
  });

  if (!user && profile.email && profile.emailVerified) {
    // Same verified email as an existing account → link the provider to it.
    user = await User.findOne({ email: profile.email });
    if (user) {
      user.authProviders.push({ provider: profile.provider, providerId: profile.providerId });
      user.emailVerified = true;
    }
  }

  let isNew = false;
  if (!user) {
    if (!input.role)
      throw ApiError.badRequest('Choose how you will use Pocket Wrench to finish signing up', 'ROLE_REQUIRED');
    const fullName = input.fullName?.trim() || profile.name || profile.email?.split('@')[0] || 'Pocket Wrench user';
    user = await User.create({
      role: input.role,
      fullName,
      email: profile.email,
      emailVerified: Boolean(profile.email && profile.emailVerified),
      authProviders: [{ provider: profile.provider, providerId: profile.providerId }],
      termsAcceptedAt: new Date(),
    });
    await createProfileIfMechanic(user);
    isNew = true;
  }

  if (user.status === 'deleted') throw ApiError.unauthorized('Account not found');
  const restriction = await accountRestriction(user);
  if (restriction) throw restriction;
  if (user.status === 'suspended') user.status = 'active';
  user.lastLoginAt = new Date();
  await user.save();
  return { ...(await authResponse(user, client)), isNewUser: isNew };
}

export async function refresh(refreshToken: string, client: ClientInfo) {
  const session = await rotateRefreshToken(refreshToken, client);
  const user = await User.findById(session.userId);
  if (!user || user.status === 'deleted') throw ApiError.unauthorized('Session expired, please sign in again');
  const restriction = await accountRestriction(user);
  if (restriction) throw restriction;
  return issueTokens({ id: String(user._id), role: user.role }, { ...client, persistent: session.persistent, family: session.family });
}

export async function logout(refreshToken: string | undefined, userId?: string, fcmToken?: string) {
  if (refreshToken) await revokeRefreshToken(refreshToken);
  if (userId && fcmToken) await User.updateOne({ _id: userId }, { $pull: { fcmTokens: { token: fcmToken } } });
}

export async function sendVerificationCode(userId: string, channel: OtpChannel) {
  const user = await getUserOrThrow(userId);
  const target = channel === 'phone' ? user.phone : user.email;
  if (!target) throw ApiError.badRequest(`Add a ${channel === 'phone' ? 'phone number' : 'email'} first`, 'NO_CONTACT');
  if (channel === 'phone' ? user.phoneVerified : user.emailVerified)
    return { alreadyVerified: true, sentTo: null };
  await issueOtp(target, channel === 'phone' ? 'verify_phone' : 'verify_email', channel);
  return { alreadyVerified: false, sentTo: channel === 'phone' ? maskPhone(target) : maskEmail(target) };
}

export async function confirmVerificationCode(userId: string, channel: OtpChannel, code: string) {
  const user = await getUserOrThrow(userId);
  const target = channel === 'phone' ? user.phone : user.email;
  if (!target) throw ApiError.badRequest('Nothing to verify', 'NO_CONTACT');
  await verifyOtp(target, channel === 'phone' ? 'verify_phone' : 'verify_email', code);
  if (channel === 'phone') user.phoneVerified = true;
  else user.emailVerified = true;
  await user.save();
  return serializeMe(user);
}

export async function forgotPassword(email: string) {
  const user = await User.findOne({ email, status: { $ne: 'deleted' } }).lean();
  // Same response whether or not the account exists, so emails can't be enumerated.
  if (user) await issueOtp(email, 'reset_password', 'email').catch((err) => {
    if (err instanceof ApiError && err.code === 'OTP_COOLDOWN') throw err;
  });
  return { sent: true };
}

export async function resetPassword(input: { email: string; code: string; newPassword: string }) {
  await verifyOtp(input.email, 'reset_password', input.code);
  const user = await User.findOne({ email: input.email, status: { $ne: 'deleted' } });
  if (!user) throw ApiError.badRequest('The code is incorrect or has expired', 'OTP_INVALID');
  user.passwordHash = await bcrypt.hash(input.newPassword, BCRYPT_ROUNDS);
  user.emailVerified = true; // they proved access to the inbox
  await user.save();
  await revokeAllSessions(user._id);
  return { reset: true };
}

export async function changePassword(userId: string, input: { currentPassword?: string; newPassword: string }) {
  const user = await User.findById(userId).select('+passwordHash');
  if (!user) throw ApiError.notFound('User not found');
  if (user.passwordHash) {
    if (!input.currentPassword || !(await bcrypt.compare(input.currentPassword, user.passwordHash)))
      throw ApiError.badRequest('Current password is incorrect', 'WRONG_PASSWORD');
  }
  user.passwordHash = await bcrypt.hash(input.newPassword, BCRYPT_ROUNDS);
  await user.save();
  return { changed: true };
}

/** Apple requires in-app account deletion. Personal data is removed; payment records are kept for accounting. */
export async function deleteAccount(userId: string, password?: string, opts: { byAdmin?: boolean } = {}) {
  const user = await User.findById(userId).select('+passwordHash');
  if (!user || user.status === 'deleted') throw ApiError.notFound('User not found');
  if (!opts.byAdmin && user.passwordHash && (!password || !(await bcrypt.compare(password, user.passwordHash))))
    throw ApiError.badRequest('Password is incorrect', 'WRONG_PASSWORD');

  const openBookings = await Booking.exists({
    $or: [{ customerId: user._id }, { mechanicId: user._id }],
    status: { $in: ['awaiting_mechanic', 'active'] },
  });
  if (openBookings)
    throw ApiError.conflict(
      opts.byAdmin
        ? 'This account has open bookings. Cancel or resolve them first.'
        : 'Finish or cancel your open requests before deleting your account',
      'OPEN_BOOKINGS',
    );

  user.status = 'deleted';
  user.deletedAt = new Date();
  user.fullName = 'Deleted user';
  user.email = undefined;
  user.phone = undefined;
  user.passwordHash = undefined;
  user.authProviders = [];
  user.avatarKey = undefined;
  user.dateOfBirth = undefined;
  user.fcmTokens = [];
  await user.save();
  await revokeAllSessions(user._id);
  if (user.role === 'mechanic') await refreshMechanicListing(user._id);
  return { deleted: true };
}
