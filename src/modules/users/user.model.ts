import { Schema, Types, model, type HydratedDocument } from 'mongoose';
import { ROLES, type Role } from '../../core/types';

export const NOTIFICATION_PREF_KEYS = [
  /** New paid request (mechanic) / mechanic responded, accepted, declined (customer). */
  'bookingUpdates',
  'newMessage',
  'liveInvites',
  'requestResolved',
  'markedHelpful',
  /** Payments, refunds, payouts. */
  'payments',
] as const;
export type NotificationPrefKey = (typeof NOTIFICATION_PREF_KEYS)[number];

export const AUTH_PROVIDERS = ['google', 'apple'] as const;
export type AuthProvider = (typeof AUTH_PROVIDERS)[number];

export interface IUser {
  _id: Types.ObjectId;
  role: Role;
  fullName: string;
  email?: string;
  phone?: string;
  passwordHash?: string;
  emailVerified: boolean;
  phoneVerified: boolean;
  authProviders: { provider: AuthProvider; providerId: string }[];
  avatarKey?: string;
  dateOfBirth?: Date;
  cityId?: Types.ObjectId;
  onboardingCompleted: boolean;
  termsAcceptedAt?: Date;
  status: 'active' | 'suspended' | 'blocked' | 'deleted';
  /** Set while status is 'suspended'; the account works again after this time. */
  suspendedUntil?: Date | null;
  /** Why an admin restricted the account (admin panel only). */
  restrictionReason?: string | null;
  lastActiveAt?: Date;
  fcmTokens: { token: string; platform?: string; updatedAt: Date }[];
  notificationPrefs: Record<NotificationPrefKey, boolean>;
  stripeCustomerId?: string;
  lastLoginAt?: Date;
  deletedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const prefsDefinition = Object.fromEntries(NOTIFICATION_PREF_KEYS.map((k) => [k, { type: Boolean, default: true }]));

const userSchema = new Schema<IUser>(
  {
    role: { type: String, enum: ROLES, required: true, index: true },
    fullName: { type: String, required: true, trim: true, maxlength: 100 },
    email: { type: String, trim: true, lowercase: true },
    phone: { type: String, trim: true },
    passwordHash: { type: String, select: false },
    emailVerified: { type: Boolean, default: false },
    phoneVerified: { type: Boolean, default: false },
    authProviders: [
      {
        _id: false,
        provider: { type: String, enum: AUTH_PROVIDERS, required: true },
        providerId: { type: String, required: true },
      },
    ],
    avatarKey: String,
    dateOfBirth: Date,
    cityId: { type: Schema.Types.ObjectId, ref: 'CatalogItem' },
    onboardingCompleted: { type: Boolean, default: false },
    termsAcceptedAt: Date,
    status: { type: String, enum: ['active', 'suspended', 'blocked', 'deleted'], default: 'active', index: true },
    suspendedUntil: { type: Date, default: null },
    restrictionReason: { type: String, default: null },
    lastActiveAt: Date,
    fcmTokens: {
      type: [{ _id: false, token: String, platform: String, updatedAt: Date }],
      default: [],
      select: false,
    },
    notificationPrefs: { type: new Schema(prefsDefinition, { _id: false }), default: () => ({}) },
    stripeCustomerId: String,
    lastLoginAt: Date,
    deletedAt: Date,
  },
  { timestamps: true },
);

userSchema.index({ email: 1 }, { unique: true, partialFilterExpression: { email: { $type: 'string' } } });
userSchema.index({ phone: 1 }, { unique: true, partialFilterExpression: { phone: { $type: 'string' } } });
userSchema.index({ 'authProviders.provider': 1, 'authProviders.providerId': 1 });
userSchema.index({ fullName: 'text' });

export type UserDoc = HydratedDocument<IUser>;
export const User = model<IUser>('User', userSchema);
