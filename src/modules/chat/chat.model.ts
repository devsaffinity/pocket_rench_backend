import { Schema, Types, model } from 'mongoose';
import type { MediaKind } from '../media/media.model';

/** One thread per (customer, mechanic, support request). Linked to the request so context is never lost. */
export interface IConversation {
  _id: Types.ObjectId;
  customerId: Types.ObjectId;
  mechanicId: Types.ObjectId;
  requestId: Types.ObjectId;
  bookingId: Types.ObjectId;
  lastMessage?: { text: string; type: string; senderId?: Types.ObjectId; createdAt: Date };
  lastMessageAt: Date;
  unreadCustomer: number;
  unreadMechanic: number;
  /** Safety flags raised by message scanning (contact details, off-platform payment, profanity). */
  flags: string[];
  flagsReviewed: boolean;
  flagsReviewedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const conversationSchema = new Schema<IConversation>(
  {
    customerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    mechanicId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    requestId: { type: Schema.Types.ObjectId, ref: 'SupportRequest', required: true },
    bookingId: { type: Schema.Types.ObjectId, ref: 'Booking', required: true },
    lastMessage: { text: String, type: { type: String }, senderId: Schema.Types.ObjectId, createdAt: Date },
    lastMessageAt: { type: Date, default: () => new Date() },
    unreadCustomer: { type: Number, default: 0 },
    unreadMechanic: { type: Number, default: 0 },
    flags: { type: [String], default: [] },
    flagsReviewed: { type: Boolean, default: true },
    flagsReviewedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

conversationSchema.index({ customerId: 1, mechanicId: 1, requestId: 1 }, { unique: true });
conversationSchema.index({ customerId: 1, lastMessageAt: -1 });
conversationSchema.index({ mechanicId: 1, lastMessageAt: -1 });

export const Conversation = model<IConversation>('Conversation', conversationSchema);

export const MESSAGE_TYPES = ['text', 'image', 'video', 'audio', 'document', 'system'] as const;
export type MessageType = (typeof MESSAGE_TYPES)[number];

export interface IMessage {
  _id: Types.ObjectId;
  conversationId: Types.ObjectId;
  senderId?: Types.ObjectId;
  type: MessageType;
  text?: string;
  media?: {
    mediaId: Types.ObjectId;
    key: string;
    kind: MediaKind;
    mimeType: string;
    size: number;
    name?: string;
    thumbKey?: string;
    durationSec?: number;
  };
  /** System messages: machine-readable event (booking_accepted, …). */
  event?: string;
  /** Client-generated id so a retried send doesn't create duplicates. */
  clientId?: string;
  readAt?: Date;
  removedAt?: Date;
  /** Set when an admin removed the message (moderation). */
  removedByAdminName?: string | null;
  removalReason?: string | null;
  flagReasons: string[];
  createdAt: Date;
  updatedAt: Date;
}

const messageSchema = new Schema<IMessage>(
  {
    conversationId: { type: Schema.Types.ObjectId, ref: 'Conversation', required: true },
    senderId: { type: Schema.Types.ObjectId, ref: 'User' },
    type: { type: String, enum: MESSAGE_TYPES, required: true },
    text: { type: String, maxlength: 4000 },
    media: {
      mediaId: Schema.Types.ObjectId,
      key: String,
      kind: { type: String },
      mimeType: String,
      size: Number,
      name: String,
      thumbKey: String,
      durationSec: Number,
    },
    event: String,
    clientId: String,
    readAt: Date,
    removedAt: Date,
    removedByAdminName: { type: String, default: null },
    removalReason: { type: String, default: null },
    flagReasons: { type: [String], default: [] },
  },
  { timestamps: true },
);

messageSchema.index({ conversationId: 1, _id: -1 });
messageSchema.index(
  { conversationId: 1, senderId: 1, clientId: 1 },
  { unique: true, partialFilterExpression: { clientId: { $type: 'string' } } },
);

export const Message = model<IMessage>('Message', messageSchema);
