import type { Request } from 'express';
import { AuditLog, InternalNote, type IAuditLog, type IInternalNote } from './admin.models';
import { clientIp } from './session';

export interface AuditInput {
  action: string;
  targetType: string;
  targetId: string;
  targetLabel?: string;
  reason?: string | null;
  note?: string | null;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
}

/** Writes one audit entry for the signed-in admin (or "System" when there is none). */
export async function recordAudit(req: Request | null, input: AuditInput) {
  const admin = req?.admin;
  const doc = await AuditLog.create({
    actorId: admin?.id ?? null,
    actorName: admin?.name ?? 'System',
    actorEmail: admin?.email ?? '',
    ip: req ? clientIp(req) : '',
    targetLabel: '',
    ...input,
  });
  return serializeAudit(doc.toObject());
}

export function serializeAudit(a: IAuditLog) {
  return {
    id: String(a._id),
    actorId: a.actorId ? String(a.actorId) : 'system',
    actorName: a.actorName,
    actorEmail: a.actorEmail,
    action: a.action,
    targetType: a.targetType,
    targetId: a.targetId,
    targetLabel: a.targetLabel,
    reason: a.reason ?? null,
    note: a.note ?? null,
    ip: a.ip,
    before: a.before ?? null,
    after: a.after ?? null,
    createdAt: new Date(a.createdAt).toISOString(),
  };
}

export async function auditFor(targetType: string, targetId: string, limit = 50) {
  const rows = await AuditLog.find({ targetType, targetId }).sort({ createdAt: -1 }).limit(limit).lean();
  return rows.map(serializeAudit);
}

export function serializeNote(n: IInternalNote) {
  return {
    id: String(n._id),
    targetType: n.targetType,
    targetId: n.targetId,
    authorId: String(n.authorId),
    authorName: n.authorName,
    body: n.body,
    createdAt: new Date(n.createdAt).toISOString(),
  };
}

export async function notesFor(targetType: string, targetId: string) {
  const rows = await InternalNote.find({ targetType, targetId }).sort({ createdAt: -1 }).limit(100).lean();
  return rows.map(serializeNote);
}
