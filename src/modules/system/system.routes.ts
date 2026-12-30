import { Schema, Types, model } from 'mongoose';
import { z } from 'zod';
import { env } from '../../config/env';
import { createRouter } from '../../core/router';
import { objectId } from '../../utils/validation';
import { consumeMedia, toMediaRef } from '../media/media.service';
import { getSettings } from './settings.service';

// ─── App config ────────────────────────────────────────────────

const config = createRouter('/config', 'App');

config.get('/', {
  summary: 'App configuration: fees, feature flags, support contacts, beta flag',
  handler: async () => {
    const s = await getSettings();
    return {
      beta: s.general.betaMode,
      appName: s.general.appDisplayName,
      maintenance: s.maintenance,
      versions: {
        ios: {
          min: s.versions.iosMinVersion,
          latest: s.versions.iosLatestVersion,
          forceUpdate: s.versions.iosForceUpdate,
          storeUrl: s.versions.iosStoreUrl || null,
        },
        android: {
          min: s.versions.androidMinVersion,
          latest: s.versions.androidLatestVersion,
          forceUpdate: s.versions.androidForceUpdate,
          storeUrl: s.versions.androidStoreUrl || null,
        },
      },
      currency: 'usd',
      serviceFeePercent: s.serviceFeePercent,
      commissionPercent: s.commissionPercent,
      payoutReleaseDays: s.payoutReleaseDays,
      refundWindowDays: s.refundWindowDays,
      features: s.features,
      payments: {
        provider: env.PAYMENTS_DRIVER,
        publishableKey: env.STRIPE_PUBLISHABLE_KEY ?? null,
        applePayMerchantId: env.APPLE_MERCHANT_ID ?? null,
      },
      supportEmail: s.general.supportEmail,
    };
  },
});

// ─── Beta feedback (floating flag button) & Help & Support ─────

interface IFeedback {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  type: 'bug' | 'feature' | 'support' | 'other';
  message: string;
  screen?: string;
  appVersion?: string;
  platform?: string;
  device?: string;
  attachments: ReturnType<typeof toMediaRef>[];
  status: 'new' | 'triaged' | 'in_progress' | 'fixed' | 'wont_fix' | 'closed';
  createdAt: Date;
}

const feedbackSchema = new Schema<IFeedback>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    type: { type: String, enum: ['bug', 'feature', 'support', 'other'], required: true },
    message: { type: String, required: true, maxlength: 2000 },
    screen: String,
    appVersion: String,
    platform: String,
    device: String,
    attachments: { type: Schema.Types.Mixed, default: [] },
    status: { type: String, enum: ['new', 'triaged', 'in_progress', 'fixed', 'wont_fix', 'closed'], default: 'new' },
  },
  { timestamps: true },
);
export const Feedback = model<IFeedback>('Feedback', feedbackSchema);

const feedback = createRouter('/feedback', 'App');

feedback.post('/', {
  summary: 'Send feedback / bug report / support request',
  auth: true,
  status: 201,
  body: z.object({
    type: z.enum(['bug', 'feature', 'support', 'other']),
    message: z.string().trim().min(3).max(2000),
    screen: z.string().max(100).optional(),
    appVersion: z.string().max(30).optional(),
    platform: z.enum(['ios', 'android']).optional(),
    device: z.string().max(100).optional(),
    screenshotMediaIds: z.array(objectId).max(3).optional().describe('Upload with purpose=feedback'),
  }),
  handler: async ({ user, body }) => {
    const id = new Types.ObjectId();
    const media = await consumeMedia(user.id, body.screenshotMediaIds ?? [], 'feedback', {
      kinds: ['image'],
      attachTo: { type: 'feedback', id },
    });
    const { screenshotMediaIds: _s, ...rest } = body;
    await Feedback.create({ _id: id, userId: user.id, ...rest, attachments: media.map(toMediaRef) });
    return { id: String(id), received: true };
  },
});

export const configRouter = config;
export const feedbackRouter = feedback;
