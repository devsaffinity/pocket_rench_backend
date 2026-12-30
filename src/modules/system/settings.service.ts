import { Schema, model } from 'mongoose';
import { env } from '../../config/env';

/**
 * Platform-wide settings. Defaults come from env; the admin panel overrides any key by
 * writing to the `settings` collection (one document per key or section).
 */
export const FEATURE_FLAG_KEYS = ['videoConsultation', 'onSiteVisit', 'bundleOffers', 'liveStream', 'premiumPlans'] as const;
export type FeatureFlagKey = (typeof FEATURE_FLAG_KEYS)[number];

export const FEATURE_FLAG_DESCRIPTIONS: Record<FeatureFlagKey, string> = {
  videoConsultation: 'Customers can book and join live video consultations.',
  onSiteVisit: 'Mechanics can offer on-site visits (needs the client decision on the minimum fee).',
  bundleOffers: 'Mechanics can sell bundle offers (needs the client decision on credit rules).',
  liveStream: 'Mechanics can go live and stream to followers.',
  premiumPlans: 'Mechanics can upgrade to a paid visibility plan.',
};

export interface PlatformSettings {
  serviceFeePercent: number;
  commissionPercent: number;
  payoutReleaseDays: number;
  autoResolveDays: number;
  refundWindowDays: number;
  mechanicRefundResponseHours: number;
  features: Record<FeatureFlagKey, boolean>;
  general: { betaMode: boolean; appDisplayName: string; supportEmail: string };
  versions: {
    iosMinVersion: string;
    iosLatestVersion: string;
    iosForceUpdate: boolean;
    iosStoreUrl: string;
    androidMinVersion: string;
    androidLatestVersion: string;
    androidForceUpdate: boolean;
    androidStoreUrl: string;
  };
  maintenance: { enabled: boolean; message: string };
  marketplace: { nearMeRadiusMiles: number; verificationSlaMinutes: number; maxAttachmentsPerRequest: number };
}

interface ISetting {
  _id: string;
  value: unknown;
  updatedAt?: Date;
}

const settingSchema = new Schema<ISetting>(
  { _id: { type: String, required: true }, value: Schema.Types.Mixed },
  { timestamps: true },
);
export const Setting = model<ISetting>('Setting', settingSchema);

function defaults(): PlatformSettings {
  return {
    serviceFeePercent: env.SERVICE_FEE_PERCENT,
    commissionPercent: env.COMMISSION_PERCENT,
    payoutReleaseDays: env.PAYOUT_RELEASE_DAYS,
    autoResolveDays: env.AUTO_RESOLVE_DAYS,
    refundWindowDays: env.REFUND_WINDOW_DAYS,
    mechanicRefundResponseHours: env.MECHANIC_REFUND_RESPONSE_HOURS,
    features: {
      videoConsultation: false,
      onSiteVisit: false,
      bundleOffers: false,
      liveStream: false,
      premiumPlans: false,
    },
    general: { betaMode: true, appDisplayName: 'Pocket Wrench', supportEmail: env.SUPPORT_EMAIL },
    versions: {
      iosMinVersion: '1.0.0',
      iosLatestVersion: '1.0.0',
      iosForceUpdate: false,
      iosStoreUrl: '',
      androidMinVersion: '1.0.0',
      androidLatestVersion: '1.0.0',
      androidForceUpdate: false,
      androidStoreUrl: '',
    },
    maintenance: { enabled: false, message: 'Pocket Wrench is down for maintenance. Please try again shortly.' },
    marketplace: { nearMeRadiusMiles: 15, verificationSlaMinutes: 24 * 60, maxAttachmentsPerRequest: 10 },
  };
}

const SECTION_KEYS = ['features', 'general', 'versions', 'maintenance', 'marketplace'] as const;

let cache: { value: PlatformSettings; updatedAt: Date | null; at: number } | null = null;
const TTL_MS = 30_000;

async function load() {
  if (cache && Date.now() - cache.at < TTL_MS) return cache;
  const base = defaults();
  const overrides = await Setting.find().lean();
  let updatedAt: Date | null = null;
  for (const { _id, value, updatedAt: at } of overrides) {
    if (at && (!updatedAt || at > updatedAt)) updatedAt = at;
    if ((SECTION_KEYS as readonly string[]).includes(_id) && value && typeof value === 'object') {
      Object.assign((base as unknown as Record<string, object>)[_id]!, value);
    } else if (_id in base) (base as unknown as Record<string, unknown>)[_id] = value;
  }
  cache = { value: base, updatedAt, at: Date.now() };
  return cache;
}

export async function getSettings(): Promise<PlatformSettings> {
  return (await load()).value;
}

export async function settingsUpdatedAt(): Promise<Date | null> {
  return (await load()).updatedAt;
}

export async function setSetting<K extends keyof PlatformSettings>(key: K, value: PlatformSettings[K] | Partial<PlatformSettings[K]>): Promise<void> {
  await Setting.updateOne({ _id: key }, { value }, { upsert: true });
  cache = null;
}

export function clearSettingsCache() {
  cache = null;
}
