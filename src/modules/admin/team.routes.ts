import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { env } from '../../config/env';
import { emailTemplates, sendEmail } from '../../services/email';
import { addDays } from '../../utils/dates';
import { ApiError } from '../../utils/errors';
import { email, idParams } from '../../utils/validation';
import { AdminRole, AdminSession, AdminUser, AuditLog, type IAdminUser } from './core/admin.models';
import { createAdminRouter } from './core/admin-router';
import { serializeAdmin, serializeAdmins, serializeSession } from './core/admin.serializers';
import { auditFor, recordAudit, serializeAudit } from './core/audit';
import { listQuery, listResponse, mongoSort, searchRegex, skip, filterValue } from './core/list';
import { ALL_PERMISSIONS, isPermissionKey, SUPER_ADMIN_ROLE_ID } from './core/permissions';
import { hashToken, hasPermission, newToken, revokeAdminSessions } from './core/session';

const reasonBody = z.object({ reason: z.string().trim().min(1, 'Choose a reason.').max(300), note: z.string().trim().max(1000).optional() });

const activeSuperAdmins = () => AdminUser.countDocuments({ roleId: SUPER_ADMIN_ROLE_ID, status: 'active' });

async function loadTarget(id: string) {
  const admin = await AdminUser.findById(id);
  if (!admin) throw ApiError.notFound('Admin not found.', 'ADMIN_NOT_FOUND');
  return admin;
}

const blocked = (message: string) => ApiError.conflict(message, 'ACTION_BLOCKED');
const notApplicable = () => ApiError.conflict('This action does not apply to this admin.', 'ACTION_NOT_AVAILABLE');

async function sendInvite(admin: IAdminUser & { save?: () => Promise<unknown> }, inviterName: string) {
  const token = newToken();
  await AdminUser.updateOne(
    { _id: admin._id },
    { inviteTokenHash: hashToken(token), inviteExpiresAt: addDays(new Date(), 7) },
  );
  const role = await AdminRole.findById(admin.roleId).lean();
  const url = `${env.ADMIN_APP_URL}/accept-invite?token=${encodeURIComponent(token)}`;
  await sendEmail({ to: admin.email, ...emailTemplates.adminLink('invite', url, { roleName: role?.name, inviterName }) });
  return url;
}

// ─── Team ───────────────────────────────────────────────────────

const team = createAdminRouter('/team');

team.get('', {
  permission: 'team.view',
  query: listQuery,
  handler: async ({ query }) => {
    const filter: Record<string, unknown> = {};
    const roleId = filterValue(query, 'roleId');
    const status = filterValue(query, 'status');
    const twoFactor = filterValue(query, 'twoFactor');
    if (roleId) filter.roleId = roleId;
    if (status) filter.status = status;
    if (twoFactor === 'on') filter.twoFactorEnabled = true;
    if (twoFactor === 'off') filter.twoFactorEnabled = false;
    const rx = searchRegex(query.q);
    if (rx) {
      const roleIds = (await AdminRole.find({ name: rx }, { _id: 1 }).lean()).map((r) => r._id);
      filter.$or = [{ name: rx }, { email: rx }, { roleId: { $in: roleIds } }];
    }
    const [rows, total, all] = await Promise.all([
      AdminUser.find(filter)
        .sort(mongoSort(query.sort, { name: 'name', email: 'email', createdAt: 'createdAt', lastLoginAt: 'lastLoginAt', status: 'status' }))
        .skip(skip(query))
        .limit(query.pageSize)
        .lean(),
      AdminUser.countDocuments(filter),
      AdminUser.find({}, { status: 1, twoFactorEnabled: 1, roleId: 1 }).lean(),
    ]);
    const active = all.filter((a) => a.status === 'active');
    return listResponse(await serializeAdmins(rows), total, query, {
      summary: {
        totalAdmins: all.length,
        activeAdmins: active.length,
        pendingInvites: all.filter((a) => a.status === 'invited').length,
        deactivatedAdmins: all.filter((a) => a.status === 'deactivated').length,
        activeWithoutTwoFactor: active.filter((a) => !a.twoFactorEnabled).length,
        activeSuperAdmins: active.filter((a) => a.roleId === SUPER_ADMIN_ROLE_ID).length,
      },
    });
  },
});

team.get('/:id', {
  permission: 'team.view',
  params: idParams,
  handler: async ({ req, params, admin }) => {
    const target = await loadTarget(params.id);
    const role = await AdminRole.findById(target.roleId).lean();
    const sessions = await AdminSession.find({ adminId: target._id, revokedAt: null, expiresAt: { $gt: new Date() } })
      .sort({ lastActiveAt: -1 })
      .lean();
    const recent = hasPermission(req, 'audit.view')
      ? (await AuditLog.find({ actorId: target._id }).sort({ createdAt: -1 }).limit(20).lean()).map(serializeAudit)
      : null;
    return {
      admin: await serializeAdmin(target.toObject()),
      role: role ? { id: role._id, name: role.name, description: role.description, isSystem: role.isSystem } : null,
      sessions: sessions.map((s) => serializeSession(s, admin.sessionId)),
      accountHistory: await auditFor('admin', params.id),
      recentActivity: recent,
      activeSuperAdmins: await activeSuperAdmins(),
    };
  },
});

team.post('/invite', {
  permission: 'team.manage',
  status: 201,
  body: z.object({ name: z.string().trim().min(2, 'Enter their full name.').max(80), email, roleId: z.string().min(1) }),
  handler: async ({ req, admin, body }) => {
    const role = await AdminRole.findById(body.roleId).lean();
    if (!role) throw ApiError.badRequest('Choose a role that exists.', 'INVALID_ROLE');
    if (await AdminUser.exists({ email: body.email }))
      throw ApiError.conflict('An admin with this email already exists.', 'EMAIL_EXISTS');
    const created = await AdminUser.create({
      name: body.name,
      email: body.email,
      roleId: role._id,
      status: 'invited',
      invitedBy: admin.id,
    });
    await sendInvite(created.toObject(), admin.name);
    await recordAudit(req, {
      action: 'admin.invited',
      targetType: 'admin',
      targetId: String(created._id),
      targetLabel: created.email,
      after: { name: created.name, email: created.email, roleName: role.name, status: 'invited' },
    });
    return serializeAdmin(created.toObject());
  },
});

team.patch('/:id/role', {
  permission: 'team.manage',
  params: idParams,
  body: z.object({ roleId: z.string().min(1) }),
  handler: async ({ req, admin, params, body }) => {
    const target = await loadTarget(params.id);
    const next = await AdminRole.findById(body.roleId).lean();
    if (!next) throw ApiError.badRequest('Choose a role that exists.', 'INVALID_ROLE');
    if (next._id === target.roleId) throw ApiError.conflict(`${target.name} already has this role.`, 'ROLE_UNCHANGED');
    if (admin.id === params.id)
      throw ApiError.conflict('You cannot change your own role. Ask another admin who manages the team.', 'ROLE_CHANGE_BLOCKED');
    if (
      next._id !== SUPER_ADMIN_ROLE_ID &&
      target.roleId === SUPER_ADMIN_ROLE_ID &&
      target.status === 'active' &&
      (await activeSuperAdmins()) <= 1
    )
      throw ApiError.conflict('Cannot demote the last active Super Admin.', 'ROLE_CHANGE_BLOCKED');
    const before = (await AdminRole.findById(target.roleId).lean())?.name ?? target.roleId;
    target.roleId = next._id;
    await target.save();
    await recordAudit(req, {
      action: 'admin.role_changed',
      targetType: 'admin',
      targetId: params.id,
      targetLabel: target.email,
      before: { roleName: before },
      after: { roleName: next.name },
    });
    return serializeAdmin(target.toObject());
  },
});

team.post('/:id/resend-invite', {
  permission: 'team.manage',
  params: idParams,
  handler: async ({ req, admin, params }) => {
    const target = await loadTarget(params.id);
    if (target.status !== 'invited') throw notApplicable();
    await sendInvite(target.toObject(), admin.name);
    await recordAudit(req, { action: 'admin.invite_resent', targetType: 'admin', targetId: params.id, targetLabel: target.email });
    return serializeAdmin(target.toObject());
  },
});

team.post('/:id/revoke-invite', {
  permission: 'team.manage',
  params: idParams,
  body: reasonBody,
  handler: async ({ req, params, body }) => {
    const target = await loadTarget(params.id);
    if (target.status !== 'invited') throw notApplicable();
    await target.deleteOne();
    await recordAudit(req, {
      action: 'admin.invite_revoked',
      targetType: 'admin',
      targetId: params.id,
      targetLabel: target.email,
      reason: body.reason,
      note: body.note,
      before: { status: 'invited', email: target.email },
    });
    return { ok: true };
  },
});

team.post('/:id/deactivate', {
  permission: 'team.manage',
  params: idParams,
  body: reasonBody,
  handler: async ({ req, admin, params, body }) => {
    const target = await loadTarget(params.id);
    if (target.status !== 'active') throw notApplicable();
    if (admin.id === params.id) throw blocked('You cannot deactivate your own admin account.');
    if (target.roleId === SUPER_ADMIN_ROLE_ID && (await activeSuperAdmins()) <= 1)
      throw blocked('Cannot deactivate the last active Super Admin.');
    target.status = 'deactivated';
    await target.save();
    const closed = await revokeAdminSessions(params.id);
    await recordAudit(req, {
      action: 'admin.deactivated',
      targetType: 'admin',
      targetId: params.id,
      targetLabel: target.email,
      reason: body.reason,
      note: body.note,
      before: { status: 'active', openSessions: closed },
      after: { status: 'deactivated', openSessions: 0 },
    });
    return serializeAdmin(target.toObject());
  },
});

team.post('/:id/reactivate', {
  permission: 'team.manage',
  params: idParams,
  body: reasonBody,
  handler: async ({ req, params, body }) => {
    const target = await loadTarget(params.id);
    if (target.status !== 'deactivated') throw notApplicable();
    target.status = 'active';
    await target.save();
    await recordAudit(req, {
      action: 'admin.reactivated',
      targetType: 'admin',
      targetId: params.id,
      targetLabel: target.email,
      reason: body.reason,
      note: body.note,
      before: { status: 'deactivated' },
      after: { status: 'active' },
    });
    return serializeAdmin(target.toObject());
  },
});

team.post('/:id/reset-2fa', {
  permission: 'team.manage',
  params: idParams,
  body: reasonBody,
  handler: async ({ req, admin, params, body }) => {
    const target = await loadTarget(params.id);
    if (target.status !== 'active' || !target.twoFactorEnabled) throw notApplicable();
    if (admin.id === params.id) throw blocked('Reset your own two-factor from your profile.');
    await AdminUser.updateOne(
      { _id: target._id },
      { twoFactorEnabled: false, $unset: { twoFactorSecret: 1, pendingTwoFactorSecret: 1 }, backupCodeHashes: [] },
    );
    await revokeAdminSessions(params.id);
    await recordAudit(req, {
      action: 'admin.2fa_reset_by_staff',
      targetType: 'admin',
      targetId: params.id,
      targetLabel: target.email,
      reason: body.reason,
      note: body.note,
      before: { twoFactorEnabled: true },
      after: { twoFactorEnabled: false },
    });
    return serializeAdmin((await AdminUser.findById(params.id).lean())!);
  },
});

team.post('/:id/force-signout', {
  permission: 'team.manage',
  params: idParams,
  body: reasonBody,
  handler: async ({ req, admin, params, body }) => {
    const target = await loadTarget(params.id);
    if (target.status !== 'active') throw notApplicable();
    if (admin.id === params.id) throw blocked('Manage your own sessions from your profile.');
    const closed = await revokeAdminSessions(params.id);
    await recordAudit(req, {
      action: 'admin.forced_signout',
      targetType: 'admin',
      targetId: params.id,
      targetLabel: target.email,
      reason: body.reason,
      note: body.note,
      before: { openSessions: closed },
      after: { openSessions: 0 },
    });
    return serializeAdmin(target.toObject());
  },
});

// ─── Roles ──────────────────────────────────────────────────────

const roles = createAdminRouter('/roles');

async function serializeRoles() {
  const [rows, counts] = await Promise.all([
    AdminRole.find().sort({ isSystem: -1, createdAt: 1 }).lean(),
    AdminUser.aggregate<{ _id: string; n: number }>([
      { $match: { status: { $ne: 'deactivated' } } },
      { $group: { _id: '$roleId', n: { $sum: 1 } } },
    ]),
  ]);
  const byRole = new Map(counts.map((c) => [c._id, c.n]));
  return rows.map((r) => ({
    id: r._id,
    name: r.name,
    description: r.description,
    isSystem: r.isSystem,
    isEditable: r.isEditable,
    permissions: r._id === SUPER_ADMIN_ROLE_ID ? [...ALL_PERMISSIONS] : r.permissions,
    memberCount: byRole.get(r._id) ?? 0,
    createdAt: new Date(r.createdAt).toISOString(),
    updatedAt: new Date(r.updatedAt).toISOString(),
  }));
}

async function roleById(id: string) {
  const role = (await serializeRoles()).find((r) => r.id === id);
  if (!role) throw ApiError.notFound('Role not found.', 'ROLE_NOT_FOUND');
  return role;
}

const roleBody = z.object({
  name: z.string().trim().min(2, 'Use a name of 2 to 60 characters.').max(60, 'Use a name of 2 to 60 characters.'),
  description: z.string().trim().min(4).max(240),
  permissions: z
    .array(z.string())
    .refine((list) => list.every(isPermissionKey), 'The permission list contains unknown entries.'),
});

async function assertNameFree(name: string, exceptId?: string) {
  const rx = new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
  const taken = await AdminRole.findOne({ name: rx, ...(exceptId ? { _id: { $ne: exceptId } } : {}) }).lean();
  if (taken) throw ApiError.conflict(`A role called “${name}” already exists.`, 'ROLE_NAME_TAKEN');
}

const sortPerms = (list: string[]) => ALL_PERMISSIONS.filter((p) => list.includes(p));

// Any signed-in admin can read roles (invite form, filters); changes need roles.manage.
roles.get('', { handler: () => serializeRoles() });

roles.get('/:id', {
  permission: ['roles.manage', 'team.view'],
  params: z.object({ id: z.string().min(1).max(80) }),
  handler: async ({ params }) => {
    const role = await roleById(params.id);
    const members = await AdminUser.find({ roleId: params.id }).sort({ name: 1 }).lean();
    return {
      role,
      members: members.map((a) => ({
        id: String(a._id),
        name: a.name,
        email: a.email,
        avatarUrl: a.avatarUrl ?? null,
        status: a.status,
        lastLoginAt: a.lastLoginAt ? new Date(a.lastLoginAt).toISOString() : null,
      })),
      audit: await auditFor('role', params.id),
    };
  },
});

roles.post('', {
  permission: 'roles.manage',
  status: 201,
  body: roleBody,
  handler: async ({ req, body }) => {
    await assertNameFree(body.name);
    const id = `role_custom_${randomBytes(5).toString('hex')}`;
    await AdminRole.create({
      _id: id,
      name: body.name,
      description: body.description,
      isSystem: false,
      isEditable: true,
      permissions: sortPerms(body.permissions),
    });
    await recordAudit(req, {
      action: 'role.created',
      targetType: 'role',
      targetId: id,
      targetLabel: body.name,
      after: { name: body.name, permissions: sortPerms(body.permissions) },
    });
    return roleById(id);
  },
});

roles.put('/:id', {
  permission: 'roles.manage',
  params: z.object({ id: z.string().min(1).max(80) }),
  body: roleBody,
  handler: async ({ req, params, body }) => {
    const role = await AdminRole.findById(params.id);
    if (!role) throw ApiError.notFound('Role not found.', 'ROLE_NOT_FOUND');
    if (!role.isEditable) throw ApiError.conflict('Super Admin always has every permission.', 'ROLE_LOCKED');
    if (role.isSystem && body.name.toLowerCase() !== role.name.toLowerCase())
      throw ApiError.conflict('Built-in roles keep their name.', 'SYSTEM_ROLE_NAME');
    await assertNameFree(body.name, params.id);
    const before = { name: role.name, description: role.description, permissions: role.permissions };
    role.name = body.name;
    role.description = body.description;
    role.permissions = sortPerms(body.permissions);
    await role.save();
    await recordAudit(req, {
      action: 'role.updated',
      targetType: 'role',
      targetId: params.id,
      targetLabel: role.name,
      before,
      after: { name: role.name, description: role.description, permissions: role.permissions },
    });
    return roleById(params.id);
  },
});

roles.delete('/:id', {
  permission: 'roles.manage',
  params: z.object({ id: z.string().min(1).max(80) }),
  handler: async ({ req, params }) => {
    const role = await AdminRole.findById(params.id);
    if (!role) throw ApiError.notFound('Role not found.', 'ROLE_NOT_FOUND');
    if (role.isSystem) throw ApiError.conflict('Built-in roles can’t be deleted.', 'SYSTEM_ROLE');
    const members = await AdminUser.countDocuments({ roleId: params.id });
    if (members > 0)
      throw ApiError.conflict(`Move the ${members} admin(s) with this role to another role first.`, 'ROLE_IN_USE');
    await role.deleteOne();
    await recordAudit(req, {
      action: 'role.deleted',
      targetType: 'role',
      targetId: params.id,
      targetLabel: role.name,
      before: { name: role.name, permissions: role.permissions },
    });
    return { ok: true };
  },
});

// ─── Audit log ──────────────────────────────────────────────────

const audit = createAdminRouter('/audit-log');

audit.get('', {
  // Entity pages read their own audit trail; the full log needs audit.view.
  query: listQuery,
  handler: async ({ req, query }) => {
    const targetType = filterValue(query, 'targetType');
    const targetId = filterValue(query, 'targetId');
    if (!hasPermission(req, 'audit.view') && !(targetType && targetId))
      throw ApiError.forbidden('You do not have permission to do this.');
    const filter: Record<string, unknown> = {};
    const actorId = filterValue(query, 'actorId');
    const action = filterValue(query, 'action');
    if (actorId) filter.actorId = /^[a-f\d]{24}$/i.test(actorId) ? actorId : null;
    if (action) filter.action = searchRegex(action);
    if (targetType) filter.targetType = targetType;
    if (targetId) filter.targetId = targetId;
    const from = filterValue(query, 'from');
    const to = filterValue(query, 'to');
    if (from || to) {
      filter.createdAt = {
        ...(from ? { $gte: new Date(from) } : {}),
        ...(to ? { $lte: new Date(/^\d{4}-\d{2}-\d{2}$/.test(to) ? `${to}T23:59:59.999Z` : to) } : {}),
      };
    }
    const rx = searchRegex(query.q);
    if (rx) filter.$or = [{ action: rx }, { actorName: rx }, { actorEmail: rx }, { targetLabel: rx }, { targetId: rx }, { reason: rx }];
    const [rows, total] = await Promise.all([
      AuditLog.find(filter)
        .sort(mongoSort(query.sort, { createdAt: 'createdAt', action: 'action', actorName: 'actorName' }))
        .skip(skip(query))
        .limit(query.pageSize)
        .lean(),
      AuditLog.countDocuments(filter),
    ]);
    return listResponse(rows.map(serializeAudit), total, query);
  },
});

export { team as teamRouter, roles as rolesRouter, audit as auditRouter, sendInvite };
