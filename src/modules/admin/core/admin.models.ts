import { Schema, Types, model, type HydratedDocument } from 'mongoose';

// ─── Admin accounts ─────────────────────────────────────────────

export const ADMIN_STATUSES = ['active', 'invited', 'deactivated'] as const;
export type AdminStatus = (typeof ADMIN_STATUSES)[number];

export interface IAdminUser {
  _id: Types.ObjectId;
  name: string;
  email: string;
  avatarUrl?: string | null;
  roleId: string;
  status: AdminStatus;
  passwordHash?: string;
  /** Active TOTP secret (base32). */
  twoFactorSecret?: string;
  /** Secret generated during setup; becomes active after the first valid code. */
  pendingTwoFactorSecret?: string;
  twoFactorEnabled: boolean;
  /** sha256 hashes of unused backup codes. */
  backupCodeHashes: string[];
  pendingBackupCodeHashes: string[];
  failedLoginAttempts: number;
  lockedUntil?: Date | null;
  inviteTokenHash?: string | null;
  inviteExpiresAt?: Date | null;
  invitedBy?: Types.ObjectId | null;
  resetTokenHash?: string | null;
  resetExpiresAt?: Date | null;
  lastLoginAt?: Date | null;
  /** Admin notification center state. */
  inboxSeenAt?: Date | null;
  inboxDismissed: { key: string; id: string; at: Date }[];
  createdAt: Date;
  updatedAt: Date;
}

const adminUserSchema = new Schema<IAdminUser>(
  {
    name: { type: String, required: true, trim: true, maxlength: 100 },
    email: { type: String, required: true, trim: true, lowercase: true, unique: true },
    avatarUrl: { type: String, default: null },
    roleId: { type: String, required: true, index: true },
    status: { type: String, enum: ADMIN_STATUSES, default: 'invited', index: true },
    passwordHash: { type: String, select: false },
    twoFactorSecret: { type: String, select: false },
    pendingTwoFactorSecret: { type: String, select: false },
    twoFactorEnabled: { type: Boolean, default: false },
    backupCodeHashes: { type: [String], default: [], select: false },
    pendingBackupCodeHashes: { type: [String], default: [], select: false },
    failedLoginAttempts: { type: Number, default: 0 },
    lockedUntil: { type: Date, default: null },
    inviteTokenHash: { type: String, default: null, index: true },
    inviteExpiresAt: { type: Date, default: null },
    invitedBy: { type: Schema.Types.ObjectId, ref: 'AdminUser', default: null },
    resetTokenHash: { type: String, default: null, index: true },
    resetExpiresAt: { type: Date, default: null },
    lastLoginAt: { type: Date, default: null },
    inboxSeenAt: { type: Date, default: null },
    inboxDismissed: { type: [{ _id: false, key: String, id: String, at: Date }], default: [] },
  },
  { timestamps: true },
);

export type AdminUserDoc = HydratedDocument<IAdminUser>;
export const AdminUser = model<IAdminUser>('AdminUser', adminUserSchema);

// ─── Roles ──────────────────────────────────────────────────────

export interface IAdminRole {
  /** Stable string id (system roles use `role_*`, custom roles `role_<random>`). */
  _id: string;
  name: string;
  description: string;
  isSystem: boolean;
  isEditable: boolean;
  permissions: string[];
  createdAt: Date;
  updatedAt: Date;
}

const adminRoleSchema = new Schema<IAdminRole>(
  {
    _id: { type: String, required: true },
    name: { type: String, required: true, trim: true, maxlength: 60 },
    description: { type: String, default: '', maxlength: 300 },
    isSystem: { type: Boolean, default: false },
    isEditable: { type: Boolean, default: true },
    permissions: { type: [String], default: [] },
  },
  { timestamps: true },
);
adminRoleSchema.index({ name: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } });

export const AdminRole = model<IAdminRole>('AdminRole', adminRoleSchema);

// ─── Sessions (one per signed-in browser) ──────────────────────

export interface IAdminSession {
  _id: Types.ObjectId;
  adminId: Types.ObjectId;
  refreshTokenHash: string;
  persistent: boolean;
  expiresAt: Date;
  revokedAt?: Date | null;
  userAgent?: string;
  ip?: string;
  lastActiveAt: Date;
  createdAt: Date;
}

const adminSessionSchema = new Schema<IAdminSession>(
  {
    adminId: { type: Schema.Types.ObjectId, ref: 'AdminUser', required: true, index: true },
    refreshTokenHash: { type: String, required: true, unique: true },
    persistent: { type: Boolean, default: false },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
    userAgent: String,
    ip: String,
    lastActiveAt: { type: Date, default: () => new Date() },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
adminSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 7 * 24 * 3600 });

export const AdminSession = model<IAdminSession>('AdminSession', adminSessionSchema);

/** Short-lived login challenges (password ok, waiting for the 2FA code). */
export interface IAdminChallenge {
  _id: Types.ObjectId;
  tokenHash: string;
  adminId: Types.ObjectId;
  rememberMe: boolean;
  attempts: number;
  expiresAt: Date;
}

const adminChallengeSchema = new Schema<IAdminChallenge>({
  tokenHash: { type: String, required: true, unique: true },
  adminId: { type: Schema.Types.ObjectId, required: true },
  rememberMe: { type: Boolean, default: false },
  attempts: { type: Number, default: 0 },
  expiresAt: { type: Date, required: true },
});
adminChallengeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const AdminChallenge = model<IAdminChallenge>('AdminChallenge', adminChallengeSchema);

// ─── Audit log ──────────────────────────────────────────────────

export interface IAuditLog {
  _id: Types.ObjectId;
  actorId: Types.ObjectId | null;
  actorName: string;
  actorEmail: string;
  action: string;
  targetType: string;
  targetId: string;
  targetLabel: string;
  reason?: string | null;
  note?: string | null;
  ip: string;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  createdAt: Date;
}

const auditLogSchema = new Schema<IAuditLog>(
  {
    actorId: { type: Schema.Types.ObjectId, ref: 'AdminUser', default: null, index: true },
    actorName: { type: String, required: true },
    actorEmail: { type: String, default: '' },
    action: { type: String, required: true, index: true },
    targetType: { type: String, required: true },
    targetId: { type: String, required: true },
    targetLabel: { type: String, default: '' },
    reason: { type: String, default: null },
    note: { type: String, default: null },
    ip: { type: String, default: '' },
    before: { type: Schema.Types.Mixed, default: null },
    after: { type: Schema.Types.Mixed, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
auditLogSchema.index({ targetType: 1, targetId: 1, createdAt: -1 });
auditLogSchema.index({ createdAt: -1 });

export const AuditLog = model<IAuditLog>('AuditLog', auditLogSchema);

// ─── Internal notes on any entity ──────────────────────────────

export interface IInternalNote {
  _id: Types.ObjectId;
  targetType: string;
  targetId: string;
  authorId: Types.ObjectId;
  authorName: string;
  body: string;
  createdAt: Date;
}

const internalNoteSchema = new Schema<IInternalNote>(
  {
    targetType: { type: String, required: true },
    targetId: { type: String, required: true },
    authorId: { type: Schema.Types.ObjectId, ref: 'AdminUser', required: true },
    authorName: { type: String, required: true },
    body: { type: String, required: true, maxlength: 4000 },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
internalNoteSchema.index({ targetType: 1, targetId: 1, createdAt: -1 });

export const InternalNote = model<IInternalNote>('InternalNote', internalNoteSchema);
