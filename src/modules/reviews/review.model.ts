import { Schema, Types, model } from 'mongoose';

/** "Mark as helpful" (+ optional star rating) left by the customer on a booking. */
export interface IReview {
  _id: Types.ObjectId;
  bookingId: Types.ObjectId;
  mechanicId: Types.ObjectId;
  customerId: Types.ObjectId;
  helpful: boolean;
  rating?: number;
  comment?: string;
  removedAt?: Date;
  /** Admin moderation: hidden reviews don't count towards the mechanic's rating. */
  visible: boolean;
  hiddenReason?: string | null;
  suspiciousReason?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const reviewSchema = new Schema<IReview>(
  {
    bookingId: { type: Schema.Types.ObjectId, ref: 'Booking', required: true, unique: true },
    mechanicId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    customerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    helpful: { type: Boolean, required: true },
    rating: { type: Number, min: 1, max: 5 },
    comment: { type: String, trim: true, maxlength: 1000 },
    removedAt: Date,
    visible: { type: Boolean, default: true },
    hiddenReason: { type: String, default: null },
    suspiciousReason: { type: String, default: null },
  },
  { timestamps: true },
);

export const Review = model<IReview>('Review', reviewSchema);
