import { Schema, Types, model } from 'mongoose';

export const TICKET_CATEGORIES = ['account', 'payments', 'booking', 'technical', 'safety', 'other'] as const;
export type TicketCategory = (typeof TICKET_CATEGORIES)[number];

export interface ISupportTicket {
  _id: Types.ObjectId;
  ticketNo: string;
  userId: Types.ObjectId;
  requesterType: 'user' | 'mechanic';
  subject: string;
  category: TicketCategory;
  status: 'open' | 'pending' | 'closed';
  priority: 'low' | 'normal' | 'high';
  assignedAdminId?: Types.ObjectId | null;
  assignedAdminName?: string | null;
  lastReplyAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const ticketSchema = new Schema<ISupportTicket>(
  {
    ticketNo: { type: String, required: true, unique: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    requesterType: { type: String, enum: ['user', 'mechanic'], required: true },
    subject: { type: String, required: true, trim: true, maxlength: 150 },
    category: { type: String, enum: TICKET_CATEGORIES, default: 'other' },
    status: { type: String, enum: ['open', 'pending', 'closed'], default: 'open', index: true },
    priority: { type: String, enum: ['low', 'normal', 'high'], default: 'normal' },
    assignedAdminId: { type: Schema.Types.ObjectId, default: null },
    assignedAdminName: { type: String, default: null },
    lastReplyAt: { type: Date, default: () => new Date() },
  },
  { timestamps: true },
);

export const SupportTicket = model<ISupportTicket>('SupportTicket', ticketSchema);

export interface ITicketMessage {
  _id: Types.ObjectId;
  ticketId: Types.ObjectId;
  senderRole: 'requester' | 'admin' | 'internal_note';
  senderId: Types.ObjectId;
  senderName: string;
  body: string;
  attachments: { mediaId: Types.ObjectId; key: string; kind: string; mimeType: string; size: number; name?: string }[];
  createdAt: Date;
}

const ticketMessageSchema = new Schema<ITicketMessage>(
  {
    ticketId: { type: Schema.Types.ObjectId, ref: 'SupportTicket', required: true, index: true },
    senderRole: { type: String, enum: ['requester', 'admin', 'internal_note'], required: true },
    senderId: { type: Schema.Types.ObjectId, required: true },
    senderName: { type: String, required: true },
    body: { type: String, required: true, maxlength: 4000 },
    attachments: { type: Schema.Types.Mixed, default: [] },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

export const TicketMessage = model<ITicketMessage>('TicketMessage', ticketMessageSchema);
