import bcrypt from 'bcryptjs';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { AdminUser } from '../src/modules/admin/core/admin.models';
import { ensureAdminRoles } from '../src/modules/admin/core/bootstrap';
import { totpCode } from '../src/modules/admin/core/totp';
import { Booking } from '../src/modules/bookings/booking.model';
import {
  api,
  app,
  auth,
  bookAndPay,
  cityId,
  createCustomer,
  createRequest,
  createVerifiedMechanic,
  registerUser,
  uploadFile,
  useDatabase,
} from './helpers';

useDatabase();

const PASSWORD = 'AdminPass123';

async function createAdmin(email: string, roleId = 'role_super_admin') {
  await ensureAdminRoles();
  await AdminUser.create({ email, name: email.split('@')[0], roleId, status: 'active', passwordHash: await bcrypt.hash(PASSWORD, 4) });
}

/** A cookie-keeping client signed in as this admin. */
async function signIn(email: string) {
  const agent = request.agent(app);
  const res = await agent.post('/api/admin/auth/login').send({ email, password: PASSWORD, rememberMe: false });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body.requiresTwoFactor).toBe(false);
  return agent;
}

/** Mechanic who finished onboarding and is waiting for review (not approved). */
async function submittedMechanic() {
  const m = await registerUser('mechanic', 'Rita Wrench');
  const h = auth(m.token);
  await api()
    .put('/api/v1/mechanics/me/onboarding/experience')
    .set(h)
    .send({ trade: 'automotive-technician', yearsExperience: 8, cityId: await cityId('dallas-tx'), specialties: ['engine'] });
  await api().put('/api/v1/mechanics/me/onboarding/vehicles').set(h).send({ brands: [{ brand: 'ford' }] });
  await api()
    .put('/api/v1/mechanics/me/onboarding/expertise')
    .set(h)
    .send({ certifications: [{ name: 'Custom Hybrid Cert' }], skills: [], pricing: { standardCents: 5000, urgentCents: 9000, videoCents: 12000 } });
  const docId = await uploadFile(m.token, 'verification_document', 'application/pdf', Buffer.from('%PDF-1.4 fake'));
  await api().post('/api/v1/mechanics/me/verification/documents').set(h).send({ type: 'trade_license', mediaId: docId });
  const submit = await api().post('/api/v1/mechanics/me/verification/submit').set(h);
  expect(submit.body.data.status).toBe('pending');
  return m;
}

describe('admin auth', () => {
  it('signs in with a cookie, locks after 5 bad passwords, and supports 2FA', async () => {
    await createAdmin('owner@pw.dev');
    expect((await api().get('/api/admin/auth/me')).status).toBe(401);

    const agent = await signIn('owner@pw.dev');
    const me = await agent.get('/api/admin/auth/me');
    expect(me.body.roleName).toBe('Super Admin');
    expect(me.body.permissions).toContain('team.manage');

    // Turn on 2FA from the profile page
    const setup = await agent.post('/api/admin/auth/2fa/reset');
    expect(setup.body.otpauthUri).toMatch(/^otpauth:\/\/totp\//);
    expect(setup.body.backupCodes).toHaveLength(8);
    const bad = await agent.post('/api/admin/auth/2fa/setup').send({ code: '000000' });
    expect(bad.body.error.code).toBe('INVALID_OTP');
    const ok = await agent.post('/api/admin/auth/2fa/setup').send({ code: totpCode(setup.body.secret) });
    expect(ok.body.twoFactorEnabled).toBe(true);

    // Next sign-in needs the code; a backup code works once
    const fresh = request.agent(app);
    const step1 = await fresh.post('/api/admin/auth/login').send({ email: 'owner@pw.dev', password: PASSWORD });
    expect(step1.body.requiresTwoFactor).toBe(true);
    expect((await fresh.get('/api/admin/auth/me')).status).toBe(401);
    const step2 = await fresh
      .post('/api/admin/auth/2fa/verify')
      .send({ challengeToken: step1.body.challengeToken, code: setup.body.backupCodes[0], useBackupCode: true });
    expect(step2.status, JSON.stringify(step2.body)).toBe(200);
    expect((await fresh.get('/api/admin/auth/me')).status).toBe(200);

    // Sessions: two now; sign the other one out
    expect((await agent.get('/api/admin/auth/sessions')).body).toHaveLength(2);
    await agent.post('/api/admin/auth/sessions/revoke-others');
    expect((await fresh.get('/api/admin/auth/me')).status).toBe(401);

    // Lockout
    await createAdmin('locked@pw.dev');
    for (let i = 0; i < 5; i++) await api().post('/api/admin/auth/login').send({ email: 'locked@pw.dev', password: 'wrong-password-1' });
    const locked = await api().post('/api/admin/auth/login').send({ email: 'locked@pw.dev', password: PASSWORD });
    expect(locked.status).toBe(423);
  });

  it('invites a teammate, enforces role permissions and keeps an audit trail', async () => {
    await createAdmin('boss@pw.dev');
    const boss = await signIn('boss@pw.dev');
    const invite = await boss.post('/api/admin/team/invite').send({ name: 'Ana Analyst', email: 'ana@pw.dev', roleId: 'role_analyst' });
    expect(invite.status, JSON.stringify(invite.body)).toBe(201);
    expect(invite.body.status).toBe('invited');

    // Accept with the token (read from the stored hash by re-issuing a known one)
    const { hashToken } = await import('../src/modules/admin/core/session');
    await AdminUser.updateOne({ email: 'ana@pw.dev' }, { inviteTokenHash: hashToken('known-invite-token-123') });
    const preview = await api().get('/api/admin/auth/invite-preview?token=known-invite-token-123');
    expect(preview.body.roleName).toBe('Analyst');
    const ana = request.agent(app);
    const accepted = await ana.post('/api/admin/auth/accept-invite').send({ token: 'known-invite-token-123', name: 'Ana A.', password: 'AnalystPass1' });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);

    expect((await ana.get('/api/admin/dashboard')).status).toBe(200);
    expect((await ana.get('/api/admin/users')).status).toBe(403);

    // Can't deactivate yourself; last super admin is protected
    const self = (await boss.get('/api/admin/auth/me')).body.id;
    const selfOff = await boss.post(`/api/admin/team/${self}/deactivate`).send({ reason: 'test' });
    expect(selfOff.body.error.code).toBe('ACTION_BLOCKED');

    const audit = await boss.get('/api/admin/audit-log?targetType=admin');
    expect(audit.body.data.map((a: { action: string }) => a.action)).toEqual(
      expect.arrayContaining(['admin.invited', 'admin.invite_accepted']),
    );
  });
});

describe('admin operations', () => {
  it('reviews a mechanic, moderates users, and handles a refund request', async () => {
    await createAdmin('ops@pw.dev');
    const admin = await signIn('ops@pw.dev');

    // ── Verification center: claim → checklist → approve
    const pending = await submittedMechanic();
    const nav = await admin.get('/api/admin/nav-counts');
    expect(nav.body.pendingVerifications).toBe(1);
    const list = await admin.get('/api/admin/verifications?status=pending');
    expect(list.body.data[0].mechanicName).toBe('Rita Wrench');
    expect(list.body.data[0].hasWriteInCertifications).toBe(true);
    const approveEarly = await admin.post(`/api/admin/verifications/${pending.id}/approve`).send({});
    expect(approveEarly.body.error.code).toBe('CLAIM_REQUIRED');
    const claim = await admin.post(`/api/admin/verifications/${pending.id}/claim`);
    expect(claim.body.status).toBe('in_review');
    const noNote = await admin.post(`/api/admin/verifications/${pending.id}/approve`).send({});
    expect(noNote.body.error.code).toBe('OVERRIDE_NOTE_REQUIRED');
    await admin
      .post(`/api/admin/verifications/${pending.id}/checklist`)
      .send({ checklist: { nameMatches: true, documentLegible: true, notExpired: true, numberFormatPlausible: true, matchesClaimedTrade: true } });
    const approved = await admin.post(`/api/admin/verifications/${pending.id}/approve`).send({});
    expect(approved.body.status).toBe('approved');
    const listed = await api().get(`/api/v1/mechanics/${pending.id}`);
    expect(listed.status).toBe(200);

    // Write-in certification promoted into the catalog
    const writeIns = await admin.get('/api/admin/master-data/certifications/write-ins');
    expect(writeIns.body[0].typedName).toBe('Custom Hybrid Cert');
    await admin.post(`/api/admin/master-data/certifications/write-ins/${writeIns.body[0].id}/promote`).send({ name: 'Custom Hybrid Cert' });
    const certs = await admin.get('/api/admin/master-data/certifications');
    expect(certs.body.data.find((c: { name: string }) => c.name === 'Custom Hybrid Cert').usageCount).toBe(1);

    // Feature the mechanic: shows first in search
    const feat = await admin.post(`/api/admin/mechanics/${pending.id}/feature`).send({ durationDays: 7 });
    expect(feat.body.featured).toBe(true);

    // ── Customer moderation: suspend blocks the app, unblock restores it
    const customer = await createCustomer('dallas-tx');
    const users = await admin.get('/api/admin/users?q=Jess');
    expect(users.body.data.some((u: { id: string }) => u.id === customer.id)).toBe(true);
    const sus = await admin.post(`/api/admin/users/${customer.id}/suspend`).send({ durationDays: 1, reason: 'Spam' });
    expect(sus.body.status).toBe('suspended');
    const blockedCall = await api().get('/api/v1/users/me').set(auth(customer.token));
    expect(blockedCall.body.error.code).toBe('ACCOUNT_SUSPENDED');
    const relogin = await api().post('/api/v1/auth/login').send({ email: customer.email, password: 'Password123' });
    expect(relogin.body.error.code).toBe('ACCOUNT_SUSPENDED');
    await admin.post(`/api/admin/users/${customer.id}/unblock`).send({ reason: 'Appeal accepted' });
    const back = await api().post('/api/v1/auth/login').send({ email: customer.email, password: 'Password123' });
    expect(back.status).toBe(200);
    const token = back.body.data.tokens.accessToken as string;

    // ── Booking + refund request handled by the admin (partial refund)
    const mech = await createVerifiedMechanic('dallas-tx', 'Ken Fixit');
    const requestId = await createRequest(token);
    const bookingId = await bookAndPay(token, mech.id, requestId);
    const accepted = await api().post(`/api/v1/bookings/${bookingId}/accept`).set(auth(mech.token));
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    const refund = await api()
      .post('/api/v1/refunds')
      .set(auth(token))
      .send({ bookingId, reason: 'problem_not_resolved', details: 'The advice did not fix my car at all.', amountType: 'full' });
    expect(refund.status, JSON.stringify(refund.body)).toBe(201);

    const reqs = await admin.get('/api/admin/requests');
    expect(reqs.body.data.find((r: { id: string }) => r.id === requestId).status).toBe('disputed');

    const disputes = await admin.get('/api/admin/disputes');
    const dispute = disputes.body.data[0];
    expect(dispute.status).toBe('open');
    const detail = await admin.get(`/api/admin/disputes/${dispute.id}`);
    expect(detail.body.case.details).toContain('did not fix');
    const resolved = await admin
      .post(`/api/admin/disputes/${dispute.id}/resolve`)
      .send({ resolution: 'partial_refund', amountCents: 2000, reason: 'Partly helpful' });
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
    expect(resolved.body.status).toBe('resolved_refund');
    expect(resolved.body.approvedCents).toBe(2000);
    expect((await Booking.findById(bookingId).lean())!.refundedCents).toBe(2000);

    const txs = await admin.get('/api/admin/transactions');
    expect(txs.body.data[0].status).toBe('partially_refunded');

    // ── Settings: fees change is audited and used by /config
    const fees = await admin.patch('/api/admin/settings/payments').send({
      serviceFeePercent: 6,
      commissionPercent: 15,
      payoutReleaseDays: 3,
      autoResolveDays: 7,
      refundWindowDays: 30,
      mechanicRefundResponseHours: 48,
    });
    expect(fees.status, JSON.stringify(fees.body)).toBe(200);
    expect((await api().get('/api/v1/config')).body.data.serviceFeePercent).toBe(6);
    const history = await admin.get('/api/admin/settings/history');
    expect(history.body.entries[0].action).toBe('settings.payments.updated');

    // ── Reports from the app and admin action
    const report = await api()
      .post('/api/v1/reports')
      .set(auth(token))
      .send({ targetType: 'mechanic', targetId: mech.id, reason: 'harassment', details: 'Rude' });
    expect(report.status, JSON.stringify(report.body)).toBe(201);
    const reports = await admin.get('/api/admin/reports?status=open');
    const acted = await admin
      .post(`/api/admin/reports/${reports.body.data[0].id}/action`)
      .send({ actionType: 'suspend_user', reason: 'Harassment' });
    expect(acted.body.status).toBe('actioned');

    // ── Support ticket round trip
    const ticket = await api()
      .post('/api/v1/support/tickets')
      .set(auth(token))
      .send({ subject: 'Card charged twice', category: 'payments', message: 'I see two charges.' });
    expect(ticket.status, JSON.stringify(ticket.body)).toBe(201);
    const tickets = await admin.get('/api/admin/support-tickets');
    await admin.post(`/api/admin/support-tickets/${tickets.body.data[0].id}/reply`).send({ body: 'Looking into it now.' });
    const mine = await api().get(`/api/v1/support/tickets/${ticket.body.data.id}`).set(auth(token));
    expect(mine.body.data.messages.map((m: { from: string }) => m.from)).toEqual(['me', 'support']);

    // Dashboard still renders with real data
    const dash = await admin.get('/api/admin/dashboard?range=30d');
    expect(dash.status, JSON.stringify(dash.body)).toBe(200);
    expect(dash.body.kpis.periodRequests).toBeGreaterThanOrEqual(1);
  });
});
