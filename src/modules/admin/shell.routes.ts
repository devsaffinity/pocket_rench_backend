import { z } from 'zod';
import { CatalogItem } from '../catalog/catalog.model';
import { DEFAULT_SERVICES } from '../mechanics/service.model';
import { MechanicProfile } from '../mechanics/mechanic.model';
import { Broadcast } from '../notifications/broadcast.model';
import { Report } from '../reports/report.model';
import { SupportRequest } from '../requests/request.model';
import { SupportTicket } from '../support/ticket.model';
import { getSettings } from '../system/settings.service';
import { Feedback } from '../system/system.routes';
import { User } from '../users/user.model';
import { AdminRole, AdminUser, InternalNote } from './core/admin.models';
import { createAdminRouter } from './core/admin-router';
import { notesFor, recordAudit, serializeNote } from './core/audit';
import { searchRegex, iso } from './core/list';
import { AdminReason } from './core/reasons.model';
import { hasPermission } from './core/session';
import type { Request } from 'express';

const shell = createAdminRouter();

// ─── Sidebar badges ─────────────────────────────────────────────

shell.get('/nav-counts', {
  handler: async () => {
    const [pendingVerifications, openReports, openTickets, newFeedback] = await Promise.all([
      MechanicProfile.countDocuments({ verificationStatus: 'pending' }),
      Report.countDocuments({ status: 'open' }),
      SupportTicket.countDocuments({ status: 'open' }),
      Feedback.countDocuments({ status: 'new' }),
    ]);
    return { pendingVerifications, openReports, openTickets, newFeedback };
  },
});

// ─── Notification center (things waiting on an admin) ──────────

type QueueKey = 'verifications' | 'reports' | 'support';
interface AttentionItem {
  key: QueueKey;
  id: string;
  title: string;
  detail: string;
  createdAt: string;
  urgent: boolean;
}

const ITEM_LIMIT = 8;

async function attentionItems(req: Request): Promise<{ queues: object[]; items: AttentionItem[] }> {
  const queues: object[] = [];
  const items: AttentionItem[] = [];
  const now = Date.now();
  const summarize = (key: QueueKey, list: AttentionItem[]) => {
    queues.push({
      key,
      count: list.length,
      urgentCount: list.filter((i) => i.urgent).length,
      oldestAt: list.length ? list.map((i) => i.createdAt).sort()[0] : null,
    });
    items.push(...list);
  };

  if (hasPermission(req, 'verifications.view')) {
    const slaMs = (await getSettings()).marketplace.verificationSlaMinutes * 60_000;
    const pending = await MechanicProfile.find({ verificationStatus: 'pending' }).sort({ 'onboarding.submittedAt': 1 }).limit(200).lean();
    summarize(
      'verifications',
      pending.map((p) => {
        const at = p.onboarding.submittedAt ?? p.updatedAt;
        return {
          key: 'verifications',
          id: String(p.userId),
          title: `${p.displayName} sent documents for review`,
          detail: [p.workshopName, p.cityLabel].filter(Boolean).join(' · '),
          createdAt: iso(at)!,
          urgent: now - +new Date(at) > slaMs,
        };
      }),
    );
  }
  if (hasPermission(req, 'reports.view')) {
    const open = await Report.find({ status: 'open' }).sort({ createdAt: 1 }).limit(200).lean();
    const counts = new Map<string, number>();
    for (const r of open) counts.set(`${r.targetType}:${r.targetId}`, (counts.get(`${r.targetType}:${r.targetId}`) ?? 0) + 1);
    summarize(
      'reports',
      open.map((r) => {
        const n = counts.get(`${r.targetType}:${r.targetId}`) ?? 1;
        return {
          key: 'reports',
          id: String(r._id),
          title: `Report about ${r.targetLabel || r.targetType}`,
          detail: n > 1 ? `${r.reason.replaceAll('_', ' ')} · reported ${n} times` : r.reason.replaceAll('_', ' '),
          createdAt: iso(r.createdAt)!,
          urgent: n > 1,
        };
      }),
    );
  }
  if (hasPermission(req, 'support.view')) {
    const open = await SupportTicket.find({ status: 'open' }).sort({ createdAt: 1 }).limit(200).lean();
    const users = new Map(
      (await User.find({ _id: { $in: open.map((t) => t.userId) } }, { fullName: 1 }).lean()).map((u) => [String(u._id), u.fullName]),
    );
    summarize(
      'support',
      open.map((t) => ({
        key: 'support',
        id: String(t._id),
        title: `${users.get(String(t.userId)) ?? 'A user'} asked for help`,
        detail: t.subject,
        createdAt: iso(t.createdAt)!,
        urgent: t.priority === 'high',
      })),
    );
  }
  return { queues, items };
}

async function notificationCenter(req: Request) {
  const admin = await AdminUser.findById(req.admin!.id, { inboxSeenAt: 1, inboxDismissed: 1 }).lean();
  const { queues, items } = await attentionItems(req);
  const dismissed = new Set((admin?.inboxDismissed ?? []).map((d) => `${d.key}:${d.id}`));
  const lastSeenAt = iso(admin?.inboxSeenAt);
  const visible = items.filter((i) => !dismissed.has(`${i.key}:${i.id}`)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const broadcasts = hasPermission(req, 'notifications.view')
    ? (await Broadcast.find().sort({ scheduledOrSentAt: -1 }).limit(4).lean()).map(serializeBroadcast)
    : null;
  return {
    lastSeenAt,
    newCount: visible.filter((i) => !lastSeenAt || i.createdAt > lastSeenAt).length,
    queues,
    items: visible.slice(0, ITEM_LIMIT),
    broadcasts,
  };
}

export function serializeBroadcast(b: InstanceType<typeof Broadcast> | Record<string, any>) {
  return {
    id: String(b._id),
    title: b.title,
    body: b.body,
    audienceSummary: b.audienceSummary,
    deepLink: b.deepLink ?? '',
    status: b.status,
    scheduledOrSentAt: iso(b.scheduledOrSentAt)!,
    recipientsCount: b.recipientsCount ?? 0,
    deliveredCount: b.deliveredCount ?? 0,
    openedCount: b.openedCount ?? 0,
  };
}

const refs = z.object({
  items: z.array(z.object({ key: z.enum(['verifications', 'reports', 'support']), id: z.string().min(1).max(64) })).max(500),
  all: z.boolean().optional(),
});

shell.get('/notification-center', { handler: ({ req }) => notificationCenter(req) });

shell.post('/notification-center/seen', {
  handler: async ({ req, admin }) => {
    await AdminUser.updateOne({ _id: admin.id }, { inboxSeenAt: new Date() });
    return notificationCenter(req);
  },
});

shell.post('/notification-center/dismiss', {
  body: refs,
  handler: async ({ req, admin, body }) => {
    const list = body.all ? (await attentionItems(req)).items.map((i) => ({ key: i.key, id: i.id })) : body.items;
    const doc = await AdminUser.findById(admin.id, { inboxDismissed: 1 });
    if (doc) {
      const have = new Set(doc.inboxDismissed.map((d) => `${d.key}:${d.id}`));
      for (const r of list) if (!have.has(`${r.key}:${r.id}`)) doc.inboxDismissed.push({ ...r, at: new Date() });
      // Keep the list bounded; old dismissals refer to items that are long resolved.
      doc.inboxDismissed = doc.inboxDismissed.slice(-2000);
      await doc.save();
    }
    return { ...(await notificationCenter(req)), dismissed: list };
  },
});

shell.post('/notification-center/restore', {
  body: refs,
  handler: async ({ req, admin, body }) => {
    const restore = new Set(body.items.map((r) => `${r.key}:${r.id}`));
    const doc = await AdminUser.findById(admin.id, { inboxDismissed: 1 });
    if (doc) {
      doc.inboxDismissed = doc.inboxDismissed.filter((d) => !restore.has(`${d.key}:${d.id}`));
      await doc.save();
    }
    return notificationCenter(req);
  },
});

// ─── Global search (⌘K) ────────────────────────────────────────

shell.get('/search', {
  query: z.object({ q: z.string().trim().max(100).default('') }),
  handler: async ({ req, query }) => {
    const rx = searchRegex(query.q);
    if (!rx) return { users: [], mechanics: [], requests: [] };
    const idMatch = /^[a-f\d]{24}$/i.test(query.q) ? [{ _id: query.q }] : [];
    const [users, mechanics, requests] = await Promise.all([
      hasPermission(req, 'users.view')
        ? User.find({ role: 'customer', status: { $ne: 'deleted' }, $or: [{ fullName: rx }, { email: rx }, { phone: rx }, ...idMatch] })
            .limit(5)
            .lean()
        : [],
      hasPermission(req, 'mechanics.view')
        ? MechanicProfile.find({
            $or: [{ displayName: rx }, { workshopName: rx }, ...(idMatch.length ? [{ userId: query.q }] : [])],
          })
            .limit(5)
            .lean()
        : [],
      hasPermission(req, 'requests.view')
        ? SupportRequest.find({ $or: [{ title: rx }, ...idMatch] }).sort({ createdAt: -1 }).limit(5).lean()
        : [],
    ]);
    const owners = new Map(
      (await User.find({ _id: { $in: requests.map((r) => r.customerId) } }, { fullName: 1 }).lean()).map((u) => [String(u._id), u.fullName]),
    );
    return {
      users: users.map((u) => ({ id: String(u._id), name: u.fullName, subtitle: [u.email, u.phone].filter(Boolean).join(' · ') })),
      mechanics: mechanics.map((m) => ({
        id: String(m.userId),
        name: m.displayName,
        subtitle: [m.workshopName, m.cityLabel].filter(Boolean).join(' · '),
        verified: m.verificationStatus === 'verified',
      })),
      requests: requests.map((r) => ({
        id: String(r._id),
        title: r.title,
        subtitle: `${r.vehicle.year} ${r.vehicle.make} ${r.vehicle.model} · ${owners.get(String(r.customerId)) ?? ''}`,
      })),
    };
  },
});

// ─── Internal notes ─────────────────────────────────────────────

shell.get('/notes', {
  query: z.object({ targetType: z.string().min(1).max(40), targetId: z.string().min(1).max(64) }),
  handler: ({ query }) => notesFor(query.targetType, query.targetId),
});

shell.post('/notes', {
  status: 201,
  body: z.object({ targetType: z.string().min(1).max(40), targetId: z.string().min(1).max(64), body: z.string().trim().min(1).max(2000) }),
  handler: async ({ req, admin, body }) => {
    const note = await InternalNote.create({ ...body, authorId: admin.id, authorName: admin.name });
    await recordAudit(req, {
      action: 'note.added',
      targetType: body.targetType,
      targetId: body.targetId,
      targetLabel: body.body.slice(0, 80),
    });
    return serializeNote(note.toObject());
  },
});

// ─── Lookups for filters and forms ─────────────────────────────

export async function catalogLookups() {
  const [items, reasons, admins, roles] = await Promise.all([
    CatalogItem.find({ isActive: true }).sort({ sortOrder: 1, name: 1 }).lean(),
    AdminReason.find({ active: true }).sort({ sortOrder: 1 }).lean(),
    AdminUser.find({ status: 'active' }, { name: 1, roleId: 1 }).lean(),
    AdminRole.find({}, { name: 1 }).lean(),
  ]);
  const of = (type: string) => items.filter((i) => i.type === type);
  const specialtyNames = new Map(of('specialty').map((s) => [s.slug, s.name]));
  const roleNames = new Map(roles.map((r) => [r._id, r.name]));
  return {
    cities: of('city').map((c) => ({
      id: String(c._id),
      name: c.name,
      state: c.meta?.state ?? '',
      latitude: c.location?.coordinates[1] ?? 0,
      longitude: c.location?.coordinates[0] ?? 0,
      active: c.isActive,
      usageCount: 0,
    })),
    trades: of('trade').map((t) => ({ id: t.slug, name: t.name, active: t.isActive, usageCount: 0 })),
    specialties: of('specialty').map((s) => ({
      id: s.slug,
      name: s.name,
      icon: s.meta?.icon ?? '',
      order: s.sortOrder,
      active: s.isActive,
      usageCount: 0,
    })),
    vehicleMakes: of('brand').map((b) => ({
      id: b.slug,
      name: b.name,
      logoUrl: null,
      countryFlag: b.meta?.country ?? '',
      order: b.sortOrder,
      active: b.isActive,
      usageCount: 0,
      models: [],
    })),
    certifications: of('certification').map((c) => ({
      id: c.slug,
      name: c.name,
      issuingBody: c.meta?.issuingBody ?? '',
      requiresDocument: c.meta?.requiresDocument ?? true,
      hasExpiry: c.meta?.hasExpiry ?? false,
      active: c.isActive,
      usageCount: 0,
    })),
    skills: of('skill').map((s) => ({
      id: s.slug,
      name: s.name,
      specialtyId: s.meta?.specialty ?? '',
      specialtyName: specialtyNames.get(s.meta?.specialty ?? '') ?? '',
      active: s.isActive,
      usageCount: 0,
    })),
    pricingTiers: (['standard', 'urgent', 'video'] as const).map((kind) => ({
      id: kind,
      name: DEFAULT_SERVICES[kind].name,
      description: DEFAULT_SERVICES[kind].description,
      defaultPriceCents: 0,
      currency: 'USD',
      enabledByDefault: kind !== 'video',
      active: true,
      usageCount: 0,
    })),
    reasons: reasons.map((r) => ({
      id: r._id,
      category: r.category,
      label: r.label,
      description: r.description,
      active: r.active,
      usageCount: 0,
    })),
    admins: admins.map((a) => ({ id: String(a._id), name: a.name, roleName: roleNames.get(a.roleId) ?? '' })),
  };
}

shell.get('/lookups', { handler: () => catalogLookups() });

export default shell;
