import { Report, REPORT_REASON_LABELS, type IReport } from '../../reports/report.model';
import { displayName, loadUsers } from './mappers';
import { iso } from './list';

export async function toReports(reports: IReport[]) {
  const users = await loadUsers(reports.map((r) => r.reporterId));
  // How many reports each target has (repeat reports raise priority).
  const counts = await Report.aggregate<{ _id: { t: string; id: unknown }; n: number }>([
    { $match: { targetId: { $in: reports.map((r) => r.targetId) } } },
    { $group: { _id: { t: '$targetType', id: '$targetId' }, n: { $sum: 1 } } },
  ]);
  const countBy = new Map(counts.map((c) => [`${c._id.t}:${String(c._id.id)}`, c.n]));
  return reports.map((r) => ({
    id: String(r._id),
    targetType: r.targetType,
    targetId: String(r.targetId),
    targetOwnerId: r.targetOwnerId ? String(r.targetOwnerId) : null,
    targetLabel: r.targetLabel,
    reporterId: String(r.reporterId),
    reporterName: displayName(users.get(String(r.reporterId))),
    reason: REPORT_REASON_LABELS[r.reason] ?? r.reason,
    details: r.details ?? null,
    reportCount: countBy.get(`${r.targetType}:${String(r.targetId)}`) ?? 1,
    status: r.status,
    assignedAdminId: r.assignedAdminId ? String(r.assignedAdminId) : null,
    createdAt: iso(r.createdAt)!,
    resolution: r.resolution
      ? {
          outcome: r.resolution.outcome,
          reason: r.resolution.reason,
          note: r.resolution.note ?? null,
          adminName: r.resolution.adminName,
          resolvedAt: iso(r.resolution.resolvedAt)!,
        }
      : null,
  }));
}
