import { Schema, Types, model } from 'mongoose';
import type { MediaKind } from '../media/media.model';

export const REFUND_REASONS = ['expert_no_response', 'problem_not_resolved', 'charged_incorrectly', 'other'] as const;
export type RefundReason = (typeof REFUND_REASONS)[number];

export const REFUND_CASE_STATUSES = ['under_review', 'approved', 'rejected', 'cancelled'] as const;
export type RefundCaseStatus = (typeof REFUND_CASE_STATUSES)[number];

export const TIMELINE_EVENTS = [
  'submitted',
  'expert_notified',
  'expert_responded',
  'customer_added_info',
  'under_review',
  'approved',
  'rejected',
  'cancelled',
  'refund_issued',
] as const;

interface EvidenceItem {
  mediaId: Types.ObjectId;
  key: string;
  kind: MediaKind;
  mimeType: string;
  size: number;
  name?: string;
  addedBy: Types.ObjectId;
  addedAt: Date;
}

export interface IRefundCase {
  _id: Types.ObjectId;
  caseNo: string;
  bookingId: Types.ObjectId;
  paymentId: Types.ObjectId;
  customerId: Types.ObjectId;
  mechanicId: Types.ObjectId;
  reason: RefundReason;
  details: string;
  amountType: 'full' | 'partial';
  requestedCents: number;
  approvedCents?: number;
  evidence: EvidenceItem[];
  status: RefundCaseStatus;
  mechanicRespondBy: Date;
  mechanicResponse?: { message: string; respondedAt: Date };
  additionalInfo: { message: string; addedAt: Date }[];
  timeline: { event: (typeof TIMELINE_EVENTS)[number]; at: Date; note?: string }[];
  decidedAt?: Date;
  decidedBy?: Types.ObjectId;
  decisionNote?: string;
  providerRefundId?: string;
  createdAt: Date;
  updatedAt: Date;
}

const refundCaseSchema = new Schema<IRefundCase>(
  {
    caseNo: { type: String, required: true, unique: true },
    bookingId: { type: Schema.Types.ObjectId, ref: 'Booking', required: true, index: true },
    paymentId: { type: Schema.Types.ObjectId, ref: 'Payment', required: true },
    customerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    mechanicId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    reason: { type: String, enum: REFUND_REASONS, required: true },
    details: { type: String, required: true, maxlength: 500 },
    amountType: { type: String, enum: ['full', 'partial'], required: true },
    requestedCents: { type: Number, required: true },
    approvedCents: Number,
    evidence: [
      {
        _id: false,
        mediaId: Schema.Types.ObjectId,
        key: String,
        kind: String,
        mimeType: String,
        size: Number,
        name: String,
        addedBy: Schema.Types.ObjectId,
        addedAt: Date,
      },
    ],
    status: { type: String, enum: REFUND_CASE_STATUSES, default: 'under_review' },
    mechanicRespondBy: { type: Date, required: true },
    mechanicResponse: { message: String, respondedAt: Date },
    additionalInfo: [{ _id: false, message: String, addedAt: Date }],
    timeline: [{ _id: false, event: { type: String, enum: TIMELINE_EVENTS }, at: Date, note: String }],
    decidedAt: Date,
    decidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    decisionNote: String,
    providerRefundId: String,
  },
  { timestamps: true },
);

export const RefundCase = model<IRefundCase>('RefundCase', refundCaseSchema);
