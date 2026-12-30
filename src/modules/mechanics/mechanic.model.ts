import { Schema, Types, model } from 'mongoose';

export const VERIFICATION_STATUSES = ['incomplete', 'pending', 'verified', 'rejected'] as const;
export type VerificationStatus = (typeof VERIFICATION_STATUSES)[number];

export const PAYOUT_STATUSES = ['not_started', 'onboarding', 'verifying', 'requires_action', 'active', 'disabled'] as const;
export type PayoutStatus = (typeof PAYOUT_STATUSES)[number];

export interface IMechanicProfile {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  /** Denormalised from User for fast search listing. */
  displayName: string;
  avatarKey?: string;
  workshopName?: string;
  trade?: string;
  yearsExperience?: number;
  bio?: string;
  cityId?: Types.ObjectId;
  /** "Dallas, TX". City-level only: exact address is never stored or shown. */
  cityLabel?: string;
  location?: { type: 'Point'; coordinates: [number, number] };
  specialties: string[];
  primarySpecialty?: string;
  secondarySpecialty?: string;
  brands: { brand: string; areas: string[] }[];
  skills: string[];
  onboarding: {
    experience: boolean;
    vehicles: boolean;
    expertise: boolean;
    documents: boolean;
    submittedAt?: Date;
  };
  verificationStatus: VerificationStatus;
  verifiedAt?: Date;
  rejectionReason?: string;
  /** Visible in search: verified and account active. */
  isListed: boolean;
  /** Cheapest active, bookable service. Used for price filters and cards. */
  startingPriceCents?: number;
  stats: {
    requestsHelped: number;
    helpfulCount: number;
    ratingCount: number;
    ratingSum: number;
    avgRating: number;
  };
  isPremium: boolean;
  /** Admin-promoted listing (shown first in search) until featuredUntil. */
  featured: boolean;
  featuredUntil?: Date | null;
  /** Admin review workspace for the current verification submission. */
  review: {
    reviewerId?: Types.ObjectId | null;
    reviewerName?: string | null;
    claimedAt?: Date | null;
    checklist: {
      nameMatches: boolean;
      documentLegible: boolean;
      notExpired: boolean;
      numberFormatPlausible: boolean;
      matchesClaimedTrade: boolean;
    };
    reviewedAt?: Date | null;
  };
  stripeAccountId?: string;
  payoutStatus: PayoutStatus;
  payoutsEnabled: boolean;
  payoutDestination?: { type: 'bank_account' | 'card'; bankName?: string; last4?: string; currency?: string };
  payoutSchedule: { interval: 'daily' | 'weekly' | 'monthly'; weeklyAnchor?: string; monthlyAnchor?: number };
  /** Lower-cased text for the search box (name, workshop, specialties, skills, brands). */
  searchText: string;
  createdAt: Date;
  updatedAt: Date;
}

const mechanicSchema = new Schema<IMechanicProfile>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    displayName: { type: String, required: true },
    avatarKey: String,
    workshopName: { type: String, trim: true, maxlength: 120 },
    trade: String,
    yearsExperience: { type: Number, min: 0, max: 80 },
    bio: { type: String, maxlength: 1000 },
    cityId: { type: Schema.Types.ObjectId, ref: 'CatalogItem' },
    cityLabel: String,
    location: {
      type: { type: String, enum: ['Point'] },
      coordinates: { type: [Number], default: undefined },
    },
    specialties: { type: [String], default: [] },
    primarySpecialty: String,
    secondarySpecialty: String,
    brands: { type: [{ _id: false, brand: String, areas: { type: [String], default: [] } }], default: [] },
    skills: { type: [String], default: [] },
    onboarding: {
      experience: { type: Boolean, default: false },
      vehicles: { type: Boolean, default: false },
      expertise: { type: Boolean, default: false },
      documents: { type: Boolean, default: false },
      submittedAt: Date,
    },
    verificationStatus: { type: String, enum: VERIFICATION_STATUSES, default: 'incomplete' },
    verifiedAt: Date,
    rejectionReason: String,
    isListed: { type: Boolean, default: false },
    startingPriceCents: Number,
    stats: {
      requestsHelped: { type: Number, default: 0 },
      helpfulCount: { type: Number, default: 0 },
      ratingCount: { type: Number, default: 0 },
      ratingSum: { type: Number, default: 0 },
      avgRating: { type: Number, default: 0 },
    },
    isPremium: { type: Boolean, default: false },
    featured: { type: Boolean, default: false, index: true },
    featuredUntil: { type: Date, default: null },
    review: {
      reviewerId: { type: Schema.Types.ObjectId, default: null },
      reviewerName: { type: String, default: null },
      claimedAt: { type: Date, default: null },
      checklist: {
        nameMatches: { type: Boolean, default: false },
        documentLegible: { type: Boolean, default: false },
        notExpired: { type: Boolean, default: false },
        numberFormatPlausible: { type: Boolean, default: false },
        matchesClaimedTrade: { type: Boolean, default: false },
      },
      reviewedAt: { type: Date, default: null },
    },
    stripeAccountId: String,
    payoutStatus: { type: String, enum: PAYOUT_STATUSES, default: 'not_started' },
    payoutsEnabled: { type: Boolean, default: false },
    payoutDestination: { type: { type: String }, bankName: String, last4: String, currency: String },
    payoutSchedule: {
      interval: { type: String, enum: ['daily', 'weekly', 'monthly'], default: 'weekly' },
      weeklyAnchor: { type: String, default: 'monday' },
      monthlyAnchor: Number,
    },
    searchText: { type: String, default: '' },
  },
  { timestamps: true },
);

mechanicSchema.index({ location: '2dsphere' });
mechanicSchema.index({ isListed: 1, specialties: 1 });
mechanicSchema.index({ isListed: 1, verifiedAt: -1 });
mechanicSchema.index({ isListed: 1, 'stats.avgRating': -1 });
mechanicSchema.index({ stripeAccountId: 1 }, { sparse: true });

export const MechanicProfile = model<IMechanicProfile>('MechanicProfile', mechanicSchema);
