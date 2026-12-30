import { AdminRole } from './admin.models';
import { ALL_PERMISSIONS, DEFAULT_ROLES, SUPER_ADMIN_ROLE_ID } from './permissions';
import { AdminReason, DEFAULT_REASONS } from './reasons.model';

let done = false;

/** Inserts missing built-in roles and moderation reasons. Edits made by admins are kept. */
export async function ensureAdminRoles() {
  if (done) return;
  for (const role of DEFAULT_ROLES) {
    await AdminRole.updateOne(
      { _id: role.id },
      {
        $setOnInsert: {
          name: role.name,
          description: role.description,
          isSystem: true,
          isEditable: role.isEditable,
          permissions: [...role.permissions],
        },
      },
      { upsert: true },
    );
  }
  await AdminRole.updateOne({ _id: SUPER_ADMIN_ROLE_ID }, { permissions: [...ALL_PERMISSIONS], isEditable: false });

  if ((await AdminReason.estimatedDocumentCount()) === 0) {
    await AdminReason.insertMany(
      DEFAULT_REASONS.map((r, i) => ({ _id: `rsn_${String(i + 1).padStart(3, '0')}`, ...r, sortOrder: i })),
    );
  }
  done = true;
}
