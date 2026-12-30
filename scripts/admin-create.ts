/**
 * Creates the first admin panel account (Super Admin by default).
 *
 *   npm run admin:create -- --email you@company.com --name "Your Name"
 *       → creates an invitation and prints the accept link (also emailed)
 *   npm run admin:create -- --email you@company.com --name "Your Name" --password "Secret12345"
 *       → creates an active account directly (local development)
 *   --role role_finance   any role id (default role_super_admin)
 */
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { connectDb } from '../src/config/db';
import { AdminRole, AdminUser } from '../src/modules/admin/core/admin.models';
import { ensureAdminRoles } from '../src/modules/admin/core/bootstrap';
import { SUPER_ADMIN_ROLE_ID } from '../src/modules/admin/core/permissions';
import { sendInvite } from '../src/modules/admin/team.routes';

function arg(name: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`);
  return idx !== -1 ? process.argv[idx + 1] : undefined;
}

async function main() {
  const email = arg('email')?.trim().toLowerCase();
  const name = arg('name')?.trim();
  const password = arg('password');
  const roleId = arg('role') ?? SUPER_ADMIN_ROLE_ID;
  if (!email || !name) {
    console.error('Usage: npm run admin:create -- --email <email> --name "<name>" [--password <pw>] [--role <roleId>]');
    process.exit(1);
  }
  await connectDb();
  await ensureAdminRoles();
  if (!(await AdminRole.exists({ _id: roleId }))) throw new Error(`Unknown role ${roleId}`);
  if (await AdminUser.exists({ email })) throw new Error(`An admin with ${email} already exists`);

  if (password) {
    if (password.length < 10) throw new Error('Password must be at least 10 characters');
    await AdminUser.create({ email, name, roleId, status: 'active', passwordHash: await bcrypt.hash(password, 12) });
    console.log(`Created active admin ${email} (${roleId}). Sign in at the admin panel.`);
  } else {
    const admin = await AdminUser.create({ email, name, roleId, status: 'invited' });
    const url = await sendInvite(admin.toObject(), 'Pocket Wrench');
    console.log(`Invitation created for ${email} (${roleId}).\nAccept link (valid 7 days):\n${url}`);
  }
  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error(err instanceof Error ? err.message : err);
  await mongoose.disconnect();
  process.exit(1);
});
