import { Schema, Types, model } from 'mongoose';

export const REVIEW_STATUSES = ['pending', 'verified', 'rejected'] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

/** Proof documents reviewed by the Pocket Wrench team before a mechanic profile goes live. */
export const VERIFICATION_DOC_TYPES = ['certification', 'trade_license', 'workshop_id'] as const;
export type VerificationDocType = (typeof VERIFICATION_DOC_TYPES)[number];

export interface IVerificationDocument {
  _id: Types.ObjectId;
  mechanicId: Types.ObjectId;
  type: VerificationDocType;
  mediaId: Types.ObjectId;
  fileKey: string;
  fileName?: string;
  fileSize?: number;
  mimeType?: string;
  status: ReviewStatus;
  reviewedBy?: Types.ObjectId;
  reviewedAt?: Date;
  note?: string;
  createdAt: Date;
  updatedAt: Date;
}

const verificationDocumentSchema = new Schema<IVerificationDocument>(
  {
    mechanicId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    type: { type: String, enum: VERIFICATION_DOC_TYPES, required: true },
    mediaId: { type: Schema.Types.ObjectId, ref: 'Media', required: true },
    fileKey: { type: String, required: true },
    fileName: String,
    fileSize: Number,
    mimeType: String,
    status: { type: String, enum: REVIEW_STATUSES, default: 'pending' },
    reviewedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    reviewedAt: Date,
    note: String,
  },
  { timestamps: true },
);

export const VerificationDocument = model<IVerificationDocument>('VerificationDocument', verificationDocumentSchema);

/** Certifications listed on the profile ("ASE Master Technician · Verified · Expires Dec 2027"). */
export interface ICertification {
  _id: Types.ObjectId;
  mechanicId: Types.ObjectId;
  name: string;
  /** Catalog slug when picked from the list; empty for write-ins. */
  slug?: string;
  mediaId?: Types.ObjectId;
  fileKey?: string;
  status: ReviewStatus;
  expiresAt?: Date;
  submittedAt: Date;
  reviewedAt?: Date;
  note?: string;
  createdAt: Date;
  updatedAt: Date;
}

const certificationSchema = new Schema<ICertification>(
  {
    mechanicId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    slug: String,
    mediaId: { type: Schema.Types.ObjectId, ref: 'Media' },
    fileKey: String,
    status: { type: String, enum: REVIEW_STATUSES, default: 'pending' },
    expiresAt: Date,
    submittedAt: { type: Date, default: () => new Date() },
    reviewedAt: Date,
    note: String,
  },
  { timestamps: true },
);

export const Certification = model<ICertification>('Certification', certificationSchema);
