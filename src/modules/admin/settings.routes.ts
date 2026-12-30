import { z } from 'zod';
import { ApiError } from '../../utils/errors';
import { refreshAllListings } from './core/listings';
import {
  FEATURE_FLAG_DESCRIPTIONS,
  FEATURE_FLAG_KEYS,
  getSettings,
  setSetting,
  settingsUpdatedAt,
  type PlatformSettings,
} from '../system/settings.service';
import { AuditLog } from './core/admin.models';
import { createAdminRouter } from './core/admin-router';
import { recordAudit, serializeAudit } from './core/audit';
import { hasPermission } from './core/session';

/** Admin view of the platform settings, grouped into the sections of the Settings page. */
export async function adminSettings() {
  const s = await getSettings();
  return {
    general: s.general,
    versions: s.versions,
    maintenance: s.maintenance,
    marketplace: s.marketplace,
    payments: {
      serviceFeePercent: s.serviceFeePercent,
      commissionPercent: s.commissionPercent,
      payoutReleaseDays: s.payoutReleaseDays,
      autoResolveDays: s.autoResolveDays,
      refundWindowDays: s.refundWindowDays,
      mechanicRefundResponseHours: s.mechanicRefundResponseHours,
    },
    featureFlags: Object.fromEntries(
      FEATURE_FLAG_KEYS.map((k) => [k, { enabled: s.features[k], description: FEATURE_FLAG_DESCRIPTIONS[k] }]),
    ),
    updatedAt: (await settingsUpdatedAt())?.toISOString() ?? new Date(0).toISOString(),
  };
}

const version = z.string().trim().regex(/^\d+\.\d+(\.\d+)?$/, 'Use a version like 1.2.0');
const url = z.union([z.literal(''), z.string().trim().url('Enter a full https:// link').max(500)]);

const SECTIONS = {
  general: z.object({
    betaMode: z.boolean(),
    appDisplayName: z.string().trim().min(2).max(40),
    supportEmail: z.string().trim().email('Enter a valid email address'),
  }),
  versions: z.object({
    iosMinVersion: version,
    iosLatestVersion: version,
    iosForceUpdate: z.boolean(),
    iosStoreUrl: url,
    androidMinVersion: version,
    androidLatestVersion: version,
    androidForceUpdate: z.boolean(),
    androidStoreUrl: url,
  }),
  maintenance: z.object({ enabled: z.boolean(), message: z.string().trim().min(5).max(300) }),
  marketplace: z.object({
    nearMeRadiusMiles: z.number().int().min(1).max(200),
    verificationSlaMinutes: z.number().int().min(15).max(7 * 24 * 60),
    maxAttachmentsPerRequest: z.number().int().min(1).max(10),
  }),
  payments: z.object({
    serviceFeePercent: z.number().min(0).max(30),
    commissionPercent: z.number().min(0).max(50),
    payoutReleaseDays: z.number().int().min(0).max(30),
    autoResolveDays: z.number().int().min(1).max(60),
    refundWindowDays: z.number().int().min(1).max(180),
    mechanicRefundResponseHours: z.number().int().min(1).max(14 * 24),
  }),
  featureFlags: z.object(
    Object.fromEntries(FEATURE_FLAG_KEYS.map((k) => [k, z.object({ enabled: z.boolean() }).passthrough()])) as unknown as Record<
      (typeof FEATURE_FLAG_KEYS)[number],
      z.ZodType<{ enabled: boolean }>
    >,
  ),
} as const;
type SectionKey = keyof typeof SECTIONS;

const LABELS: Record<SectionKey, string> = {
  general: 'General',
  versions: 'App versions',
  maintenance: 'Maintenance mode',
  marketplace: 'Marketplace',
  payments: 'Fees & payments',
  featureFlags: 'Feature flags',
};

const r = createAdminRouter('/settings');

r.get('', { handler: () => adminSettings() });

r.get('/history', {
  permission: 'settings.view',
  handler: async ({ req }) => ({
    entries: hasPermission(req, 'audit.view')
      ? (await AuditLog.find({ targetType: 'settings' }).sort({ createdAt: -1 }).limit(30).lean()).map(serializeAudit)
      : null,
  }),
});

r.patch('/:section', {
  permission: 'settings.edit',
  params: z.object({ section: z.string() }),
  handler: async ({ req, params }) => {
    if (!(params.section in SECTIONS)) throw ApiError.notFound('That settings section doesn’t exist.', 'UNKNOWN_SECTION');
    const section = params.section as SectionKey;
    if (section === 'payments' && !hasPermission(req, 'payments.view') && req.admin!.roleId !== 'role_super_admin')
      throw ApiError.forbidden('Changing fees needs access to payments.');

    const parsed = SECTIONS[section].safeParse(req.body);
    if (!parsed.success) {
      const fields: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] ?? '');
        if (key && !fields[key]) fields[key] = issue.message;
      }
      throw ApiError.badRequest(parsed.error.issues[0]?.message ?? 'Some values aren’t valid.', 'SETTINGS_INVALID', { fields });
    }

    const before = (await adminSettings())[section] as Record<string, unknown>;
    const data = parsed.data as Record<string, unknown>;
    if (section === 'payments') {
      for (const [k, v] of Object.entries(data)) await setSetting(k as keyof PlatformSettings, v as never);
    } else if (section === 'featureFlags') {
      await setSetting(
        'features',
        Object.fromEntries(Object.entries(data).map(([k, v]) => [k, (v as { enabled: boolean }).enabled])) as PlatformSettings['features'],
      );
      // Switching video/on-site on or off changes which services are bookable and the "from" price.
      await refreshAllListings();
    } else {
      await setSetting(section, data as never);
    }

    const after = (await adminSettings())[section] as Record<string, unknown>;
    const changed = Object.keys(after).filter((k) => JSON.stringify(after[k]) !== JSON.stringify(before[k]));
    if (changed.length) {
      await recordAudit(req, {
        action: `settings.${section}.updated`,
        targetType: 'settings',
        targetId: section,
        targetLabel: `App settings: ${LABELS[section]}`,
        note: `Changed ${changed.join(', ')}.`,
        before,
        after,
      });
    }
    return adminSettings();
  },
});

export default r;
