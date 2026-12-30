import { AdminRole, type IAdminSession, type IAdminUser } from './admin.models';
import { permissionsForRole } from './session';

export async function serializeAdmin(a: IAdminUser, roleNames?: Map<string, string>) {
  const roleName = roleNames?.get(a.roleId) ?? (await AdminRole.findById(a.roleId).lean())?.name ?? 'Unknown role';
  return {
    id: String(a._id),
    name: a.name,
    email: a.email,
    avatarUrl: a.avatarUrl ?? null,
    roleId: a.roleId,
    roleName,
    permissions: await permissionsForRole(a.roleId),
    status: a.status,
    twoFactorEnabled: a.twoFactorEnabled,
    lastLoginAt: a.lastLoginAt ? new Date(a.lastLoginAt).toISOString() : null,
    createdAt: new Date(a.createdAt).toISOString(),
  };
}

export async function serializeAdmins(rows: IAdminUser[]) {
  const roles = await AdminRole.find({}, { name: 1 }).lean();
  const names = new Map(roles.map((r) => [r._id, r.name]));
  return Promise.all(rows.map((a) => serializeAdmin(a, names)));
}

function describeAgent(ua = '') {
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /OPR\//.test(ua)
      ? 'Opera'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Firefox\//.test(ua)
          ? 'Firefox'
          : /Safari\//.test(ua)
            ? 'Safari'
            : 'Browser';
  const device = /iPhone|iPad/.test(ua)
    ? 'iOS'
    : /Android/.test(ua)
      ? 'Android'
      : /Mac OS X/.test(ua)
        ? 'macOS'
        : /Windows/.test(ua)
          ? 'Windows'
          : /Linux/.test(ua)
            ? 'Linux'
            : 'Unknown device';
  return { browser, device };
}

export function serializeSession(s: IAdminSession, currentSessionId?: string) {
  const { browser, device } = describeAgent(s.userAgent);
  return {
    id: String(s._id),
    device,
    browser,
    ip: s.ip ?? '',
    location: '—',
    createdAt: new Date(s.createdAt).toISOString(),
    lastActiveAt: new Date(s.lastActiveAt).toISOString(),
    isCurrent: String(s._id) === currentSessionId,
  };
}
