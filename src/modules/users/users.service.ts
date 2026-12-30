import { Types } from 'mongoose';
import { mediaUrl } from '../../services/storage';
import { ApiError } from '../../utils/errors';
import { cityLabel, getCity, requireCity } from '../catalog/catalog.service';
import { consumeMedia } from '../media/media.service';
import { refreshMechanicListing } from '../mechanics/listing';
import { MechanicProfile } from '../mechanics/mechanic.model';
import { NOTIFICATION_PREF_KEYS, User, type IUser, type NotificationPrefKey } from './user.model';

export async function getUserOrThrow(userId: string | Types.ObjectId) {
  const user = await User.findById(userId).select('+passwordHash');
  if (!user || user.status === 'deleted') throw ApiError.notFound('User not found');
  return user;
}

function prefsOf(user: IUser): Record<NotificationPrefKey, boolean> {
  const raw = (user.notificationPrefs ?? {}) as Partial<Record<NotificationPrefKey, boolean>>;
  return Object.fromEntries(NOTIFICATION_PREF_KEYS.map((k) => [k, raw[k] ?? true])) as Record<
    NotificationPrefKey,
    boolean
  >;
}

/** The signed-in user's own profile. */
export async function serializeMe(user: IUser) {
  const city = await getCity(user.cityId);
  const base = {
    id: String(user._id),
    role: user.role,
    fullName: user.fullName,
    email: user.email ?? null,
    phone: user.phone ?? null,
    emailVerified: user.emailVerified,
    phoneVerified: user.phoneVerified,
    avatarUrl: mediaUrl(user.avatarKey),
    dateOfBirth: user.dateOfBirth ? user.dateOfBirth.toISOString().slice(0, 10) : null,
    city: city ? { id: String(city._id), name: city.name, state: city.meta?.state ?? null, label: cityLabel(city) } : null,
    onboardingCompleted: user.onboardingCompleted,
    hasPassword: Boolean(user.passwordHash),
    authProviders: user.authProviders.map((p) => p.provider),
    notificationPrefs: prefsOf(user),
    createdAt: user.createdAt,
  };
  if (user.role !== 'mechanic') return base;

  const profile = await MechanicProfile.findOne({ userId: user._id }).lean();
  return {
    ...base,
    mechanic: profile
      ? {
          verificationStatus: profile.verificationStatus,
          onboarding: profile.onboarding,
          onboardingProgress: onboardingProgress(profile.onboarding),
          isListed: profile.isListed,
          payoutStatus: profile.payoutStatus,
          isPremium: profile.isPremium,
        }
      : null,
  };
}

export function onboardingProgress(o: { experience: boolean; vehicles: boolean; expertise: boolean; documents: boolean }) {
  return [o.experience, o.vehicles, o.expertise, o.documents].filter(Boolean).length * 20;
}

/** What other people see about a user (chat headers, request cards). Never exposes contact details. */
export async function publicUserSummaries(ids: (string | Types.ObjectId)[]) {
  const unique = [...new Set(ids.map(String))];
  const users = await User.find({ _id: { $in: unique } })
    .select('fullName avatarKey cityId role status')
    .lean();
  const mechanics = await MechanicProfile.find({ userId: { $in: unique } })
    .select('userId verificationStatus primarySpecialty trade cityLabel')
    .lean();
  const mechanicByUser = new Map(mechanics.map((m) => [String(m.userId), m]));
  const result = new Map<string, PublicUser>();
  for (const u of users) {
    const city = await getCity(u.cityId);
    const m = mechanicByUser.get(String(u._id));
    result.set(String(u._id), {
      id: String(u._id),
      fullName: u.status === 'deleted' ? 'Deleted user' : u.fullName,
      avatarUrl: u.status === 'deleted' ? null : mediaUrl(u.avatarKey),
      role: u.role,
      city: m?.cityLabel ?? cityLabel(city),
      verified: m ? m.verificationStatus === 'verified' : undefined,
    });
  }
  return result;
}

export interface PublicUser {
  id: string;
  fullName: string;
  avatarUrl: string | null;
  role: string;
  city: string | null;
  verified?: boolean;
}

export async function updateMe(
  userId: string,
  input: {
    fullName?: string;
    email?: string;
    phone?: string;
    dateOfBirth?: string | null;
    cityId?: string;
    avatarMediaId?: string | null;
  },
) {
  const user = await getUserOrThrow(userId);

  if (input.fullName !== undefined) user.fullName = input.fullName;
  if (input.dateOfBirth !== undefined) user.dateOfBirth = input.dateOfBirth ? new Date(input.dateOfBirth) : undefined;
  if (input.cityId !== undefined) {
    await requireCity(input.cityId);
    user.cityId = new Types.ObjectId(input.cityId);
  }
  if (input.email !== undefined && input.email !== user.email) {
    if (await User.exists({ email: input.email, _id: { $ne: user._id } }))
      throw ApiError.conflict('This email is already in use', 'EMAIL_TAKEN');
    user.email = input.email;
    user.emailVerified = false;
  }
  if (input.phone !== undefined && input.phone !== user.phone) {
    if (await User.exists({ phone: input.phone, _id: { $ne: user._id } }))
      throw ApiError.conflict('This phone number is already in use', 'PHONE_TAKEN');
    user.phone = input.phone;
    user.phoneVerified = false;
  }
  if (input.avatarMediaId !== undefined) {
    if (input.avatarMediaId === null) user.avatarKey = undefined;
    else {
      const [media] = await consumeMedia(userId, [input.avatarMediaId], 'avatar', {
        kinds: ['image'],
        attachTo: { type: 'user', id: user._id },
      });
      user.avatarKey = media!.key;
    }
  }
  await user.save();

  if (user.role === 'mechanic') {
    if (input.cityId) await MechanicProfile.updateOne({ userId: user._id }, { cityId: user.cityId });
    await refreshMechanicListing(user._id);
  }
  return serializeMe(user);
}

/** Customer onboarding: "Let's set up your profile" (photo + city). */
export async function completeCustomerOnboarding(userId: string, input: { cityId: string; avatarMediaId?: string }) {
  await updateMe(userId, { cityId: input.cityId, avatarMediaId: input.avatarMediaId });
  const user = await getUserOrThrow(userId);
  user.onboardingCompleted = true;
  await user.save();
  return serializeMe(user);
}

export async function registerDevice(userId: string, token: string, platform?: string) {
  await User.updateMany({ 'fcmTokens.token': token, _id: { $ne: userId } }, { $pull: { fcmTokens: { token } } });
  await User.updateOne({ _id: userId }, { $pull: { fcmTokens: { token } } });
  await User.updateOne(
    { _id: userId },
    { $push: { fcmTokens: { $each: [{ token, platform, updatedAt: new Date() }], $slice: -10 } } },
  );
}

export async function unregisterDevice(userId: string, token: string) {
  await User.updateOne({ _id: userId }, { $pull: { fcmTokens: { token } } });
}

export async function getNotificationPrefs(userId: string) {
  return prefsOf(await getUserOrThrow(userId));
}

export async function updateNotificationPrefs(userId: string, prefs: Partial<Record<NotificationPrefKey, boolean>>) {
  const set = Object.fromEntries(Object.entries(prefs).map(([k, v]) => [`notificationPrefs.${k}`, v]));
  await User.updateOne({ _id: userId }, { $set: set });
  return getNotificationPrefs(userId);
}
