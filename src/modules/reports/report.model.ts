import { Schema, Types, model } from 'mongoose';

export const REPORT_TARGET_TYPES = ['user', 'mechanic', 'request', 'message', 'rating'] as const;
export type ReportTargetType = (typeof REPORT_TARGET_TYPES)[number];

export const REPORT_REASONS = [
  'spam',
  'harassment',
  'inappropriate_content',
  'scam_or_fraud',
  'off_platform_payment',
  'fake_profile',
  'unsafe_advice',
  'other',
] as const;

export const REPORT_REASON_LABELS: Record<(typeof REPORT_REASONS)[number], string> = {
  spam: 'Spam',
  harassment: 'Harassment or abuse',
  inappropriate_content: 'Inappropriate content',
  scam_or_fraud: 'Scam or fraud',
  off_platform_payment: 'Asked to pay outside the app',
  fake_profile: 'Fake profile',
  unsafe_advice: 'Unsafe advice',
  other: 'Other',
};

export interface IReport {
  _id: Types.ObjectId;
  reporterId: Types.ObjectId;
  targetType: ReportTargetType;
  targetId: Types.ObjectId;
  /** The account responsible for the reported content (for moderation actions). */
  targetOwnerId?: Types.ObjectId | null;
  targetLabel: string;
  reason: (typeof REPORT_REASONS)[number];
  details?: string;
  status: 'open' | 'actioned' | 'dismissed';
  assignedAdminId?: Types.ObjectId | null;
  resolution?: {
    outcome: 'dismissed' | 'warning' | 'remove_content' | 'suspend_user';
    reason: string;
    note?: string | null;
    adminName: string;
    resolvedAt: Date;
  } | null;
  createdAt: Date;
  updatedAt: Date;
}

const reportSchema = new Schema<IReport>(
  {
    reporterId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    targetType: { type: String, enum: REPORT_TARGET_TYPES, required: true },
    targetId: { type: Schema.Types.ObjectId, required: true },
    targetOwnerId: { type: Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    targetLabel: { type: String, default: '' },
    reason: { type: String, enum: REPORT_REASONS, required: true },
    details: { type: String, maxlength: 1000 },
    status: { type: String, enum: ['open', 'actioned', 'dismissed'], default: 'open', index: true },
    assignedAdminId: { type: Schema.Types.ObjectId, default: null },
    resolution: {
      type: new Schema(
        {
          outcome: { type: String, enum: ['dismissed', 'warning', 'remove_content', 'suspend_user'] },
          reason: String,
          note: String,
          adminName: String,
          resolvedAt: Date,
        },
        { _id: false },
      ),
      default: null,
    },
  },
  { timestamps: true },
);
reportSchema.index({ targetType: 1, targetId: 1, status: 1 });
// One open report per reporter and target.
reportSchema.index(
  { reporterId: 1, targetType: 1, targetId: 1 },
  { unique: true, partialFilterExpression: { status: 'open' } },
);

export const Report = model<IReport>('Report', reportSchema);
