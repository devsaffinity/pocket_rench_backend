import { describe, expect, it } from 'vitest';
import { socialVerifiers } from '../src/modules/auth/social';
import { api, auth, otpFor, registerUser, useDatabase } from './helpers';

useDatabase();

describe('auth', () => {
  it('registers, verifies the phone with the OTP, and logs in', async () => {
    const u = await registerUser('customer');
    const me = await api().get('/api/v1/users/me').set(auth(u.token));
    expect(me.body.data.phoneVerified).toBe(false);

    const wrong = await api().post('/api/v1/auth/verify/confirm').set(auth(u.token)).send({ channel: 'phone', code: '000000' });
    expect(wrong.status).toBe(400);

    const ok = await api()
      .post('/api/v1/auth/verify/confirm')
      .set(auth(u.token))
      .send({ channel: 'phone', code: otpFor(u.phone) });
    expect(ok.status).toBe(200);
    expect(ok.body.data.phoneVerified).toBe(true);

    const login = await api().post('/api/v1/auth/login').send({ email: u.email, password: 'Password123' });
    expect(login.status).toBe(200);
    expect(login.body.data.tokens.accessToken).toBeTruthy();

    const bad = await api().post('/api/v1/auth/login').send({ email: u.email, password: 'nope' });
    expect(bad.status).toBe(401);
    expect(bad.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('rejects duplicate emails and invalid input', async () => {
    const u = await registerUser('customer');
    const dup = await api()
      .post('/api/v1/auth/register')
      .send({ role: 'customer', fullName: 'X Y', email: u.email, password: 'Password123', acceptTerms: true });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('EMAIL_TAKEN');

    const invalid = await api()
      .post('/api/v1/auth/register')
      .send({ role: 'customer', fullName: 'X', email: 'not-an-email', password: 'short', acceptTerms: false });
    expect(invalid.status).toBe(422);
  });

  it('rotates refresh tokens and kills the session family when an old token is reused', async () => {
    const u = await registerUser('customer');
    const first = await api().post('/api/v1/auth/refresh').send({ refreshToken: u.refreshToken });
    expect(first.status).toBe(200);
    const next = first.body.data.refreshToken;

    const reuse = await api().post('/api/v1/auth/refresh').send({ refreshToken: u.refreshToken });
    expect(reuse.status).toBe(401);
    expect(reuse.body.error.code).toBe('REFRESH_REUSED');

    const afterReuse = await api().post('/api/v1/auth/refresh').send({ refreshToken: next });
    expect(afterReuse.status).toBe(401);
  });

  it('resets a forgotten password with the emailed code', async () => {
    const u = await registerUser('customer');
    const sent = await api().post('/api/v1/auth/forgot-password').send({ email: u.email });
    expect(sent.status).toBe(200);
    const reset = await api()
      .post('/api/v1/auth/reset-password')
      .send({ email: u.email, code: otpFor(u.email), newPassword: 'NewPassword456' });
    expect(reset.status).toBe(200);
    const login = await api().post('/api/v1/auth/login').send({ email: u.email, password: 'NewPassword456' });
    expect(login.status).toBe(200);
    // Old sessions were revoked
    const refresh = await api().post('/api/v1/auth/refresh').send({ refreshToken: u.refreshToken });
    expect(refresh.status).toBe(401);
  });

  it('social sign-in asks for a role first, then creates the account', async () => {
    socialVerifiers.google = async () => ({
      provider: 'google',
      providerId: 'g-123',
      email: 'social@test.dev',
      emailVerified: true,
      name: 'Social User',
    });
    const noRole = await api().post('/api/v1/auth/social').send({ provider: 'google', idToken: 'fake-token-123' });
    expect(noRole.status).toBe(400);
    expect(noRole.body.error.code).toBe('ROLE_REQUIRED');

    const created = await api()
      .post('/api/v1/auth/social')
      .send({ provider: 'google', idToken: 'fake-token-123', role: 'mechanic' });
    expect(created.status).toBe(200);
    expect(created.body.data.isNewUser).toBe(true);
    expect(created.body.data.user.role).toBe('mechanic');
    expect(created.body.data.user.mechanic.verificationStatus).toBe('incomplete');

    const again = await api().post('/api/v1/auth/social').send({ provider: 'google', idToken: 'fake-token-123' });
    expect(again.body.data.isNewUser).toBe(false);
  });

  it('deletes the account and blocks further access', async () => {
    const u = await registerUser('customer');
    const del = await api().delete('/api/v1/auth/account').set(auth(u.token)).send({ password: 'Password123' });
    expect(del.status).toBe(200);
    const me = await api().get('/api/v1/users/me').set(auth(u.token));
    expect(me.status).toBe(401);
  });
});
