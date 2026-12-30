import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, expect, inject } from 'vitest';
import { createApp } from '../src/app';
import { lastOtpForTests } from '../src/modules/auth/otp';
import { CatalogItem } from '../src/modules/catalog/catalog.model';
import { clearCatalogCache } from '../src/modules/catalog/catalog.service';
import { clearSettingsCache } from '../src/modules/system/settings.service';

export const app = createApp();
export const api = () => request(app);

/** Empties every collection (for a shared database where we can't drop the whole database). */
async function clearCollections() {
  const collections = await mongoose.connection.db!.collections();
  await Promise.all(collections.map((c) => c.deleteMany({})));
}

/**
 * Each test file gets its own database. With TEST_DB_NAME set (a remote database where the user can't
 * create databases), all files share that one and its collections are emptied before and after.
 */
export function useDatabase() {
  const shared = process.env.TEST_DB_NAME;
  beforeAll(async () => {
    const uri = inject('mongoUri');
    await mongoose.connect(uri, { dbName: shared ?? `test_${randomUUID().slice(0, 8)}` });
    if (shared) await clearCollections();
    await mongoose.connection.syncIndexes();
    clearCatalogCache();
    clearSettingsCache();
    await seedCatalog();
  });
  afterAll(async () => {
    if (shared) await clearCollections();
    else await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
}

export async function seedCatalog() {
  const items = [
    { type: 'city', slug: 'dallas-tx', name: 'Dallas', meta: { state: 'TX' }, location: { type: 'Point', coordinates: [-96.797, 32.7767] } },
    { type: 'city', slug: 'plano-tx', name: 'Plano', meta: { state: 'TX' }, location: { type: 'Point', coordinates: [-96.6989, 33.0198] } },
    { type: 'city', slug: 'seattle-wa', name: 'Seattle', meta: { state: 'WA' }, location: { type: 'Point', coordinates: [-122.3321, 47.6062] } },
    { type: 'trade', slug: 'automotive-technician', name: 'Automotive Technician' },
    ...['engine', 'electrical', 'diagnostics', 'transmission', 'battery'].map((slug) => ({ type: 'specialty', slug, name: slug[0]!.toUpperCase() + slug.slice(1) })),
    ...['ford', 'toyota', 'honda'].map((slug) => ({ type: 'brand', slug, name: slug[0]!.toUpperCase() + slug.slice(1) })),
    { type: 'certification', slug: 'ase-certified', name: 'ASE Certified' },
    { type: 'skill', slug: 'obd-ii-diagnostics', name: 'OBD-II Diagnostics' },
  ];
  await CatalogItem.insertMany(items);
  clearCatalogCache();
}

export async function cityId(slug: string) {
  return String((await CatalogItem.findOne({ type: 'city', slug }).lean())!._id);
}

export const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

let counter = 0;
export async function registerUser(role: 'customer' | 'mechanic', name = role === 'mechanic' ? 'King Tom' : 'Jess Monroe') {
  counter++;
  const email = `${role}${counter}-${randomUUID().slice(0, 6)}@test.dev`;
  const phone = `+1555${String(Date.now()).slice(-6)}${counter}`.slice(0, 13);
  const res = await api()
    .post('/api/v1/auth/register')
    .send({ role, fullName: name, email, phone, password: 'Password123', acceptTerms: true });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return {
    id: res.body.data.user.id as string,
    email,
    phone: res.body.data.user.phone as string,
    token: res.body.data.tokens.accessToken as string,
    refreshToken: res.body.data.tokens.refreshToken as string,
  };
}

export const otpFor = (target: string) => lastOtpForTests(target)!;

/** Upload through the local storage driver exactly like the app would (upload-url → PUT → complete). */
export async function uploadFile(token: string, purpose: string, mimeType = 'image/png', bytes = Buffer.from('fake-image-bytes')) {
  const init = await api()
    .post('/api/v1/media/upload-url')
    .set(auth(token))
    .send({ purpose, mimeType, size: bytes.length, fileName: `file.${mimeType.split('/')[1]}` });
  expect(init.status, JSON.stringify(init.body)).toBe(201);
  const path = new URL(init.body.data.uploadUrl).pathname;
  const put = await api().put(path).set('Content-Type', mimeType).send(bytes);
  expect(put.status, JSON.stringify(put.body)).toBe(200);
  const done = await api().post(`/api/v1/media/${init.body.data.mediaId}/complete`).set(auth(token));
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  return init.body.data.mediaId as string;
}

/** Full mechanic onboarding + admin approval (via dev route). */
export async function createVerifiedMechanic(city = 'dallas-tx', name = 'King Tom') {
  const m = await registerUser('mechanic', name);
  const h = auth(m.token);
  const step1 = await api()
    .put('/api/v1/mechanics/me/onboarding/experience')
    .set(h)
    .send({ trade: 'automotive-technician', yearsExperience: 12, cityId: await cityId(city), specialties: ['diagnostics', 'electrical'] });
  expect(step1.status, JSON.stringify(step1.body)).toBe(200);
  const step2 = await api()
    .put('/api/v1/mechanics/me/onboarding/vehicles')
    .set(h)
    .send({ brands: [{ brand: 'ford', areas: ['electrical'] }, { brand: 'toyota' }] });
  expect(step2.status, JSON.stringify(step2.body)).toBe(200);
  const step3 = await api()
    .put('/api/v1/mechanics/me/onboarding/expertise')
    .set(h)
    .send({
      certifications: [{ slug: 'ase-certified' }, { name: 'State License #48291' }],
      skills: ['obd-ii-diagnostics'],
      pricing: { standardCents: 10000, urgentCents: 15000, videoCents: 20000 },
    });
  expect(step3.status, JSON.stringify(step3.body)).toBe(200);
  const docId = await uploadFile(m.token, 'verification_document', 'application/pdf', Buffer.from('%PDF-1.4 fake'));
  const doc = await api().post('/api/v1/mechanics/me/verification/documents').set(h).send({ type: 'certification', mediaId: docId });
  expect(doc.status, JSON.stringify(doc.body)).toBe(201);
  const submit = await api().post('/api/v1/mechanics/me/verification/submit').set(h);
  expect(submit.body.data.status).toBe('pending');
  const verify = await api().post(`/api/v1/dev/mechanics/${m.id}/verification`).send({ approve: true });
  expect(verify.body.data.status).toBe('verified');
  return m;
}

export async function createCustomer(city = 'dallas-tx') {
  const c = await registerUser('customer');
  await api().post('/api/v1/users/me/onboarding').set(auth(c.token)).send({ cityId: await cityId(city) });
  return c;
}

export async function createRequest(token: string, mediaIds: string[] = []) {
  const res = await api()
    .post('/api/v1/requests')
    .set(auth(token))
    .send({
      title: 'Engine overheating at idle',
      category: 'engine',
      vehicle: { make: 'ford', model: 'F-150', year: 2019, engine: 'Ecoboost V6' },
      urgency: 'urgent',
      description: 'My F-150 starts fine, but once it warms up the RPMs dip and it stalls at lights.',
      attachmentMediaIds: mediaIds,
    });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data.id as string;
}

export async function standardServiceId(mechanicId: string) {
  const res = await api().get(`/api/v1/mechanics/${mechanicId}`);
  return res.body.data.services.find((s: { kind: string }) => s.kind === 'standard').id as string;
}

/** Customer books + pays (mock). Returns the booking id. */
export async function bookAndPay(customerToken: string, mechanicId: string, requestId: string) {
  const serviceId = await standardServiceId(mechanicId);
  const res = await api().post('/api/v1/bookings').set(auth(customerToken)).send({ mechanicId, serviceId, requestId });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const bookingId = res.body.data.booking.id as string;
  const paid = await api().post(`/api/v1/dev/payments/${bookingId}/succeed`);
  expect(paid.body.data.bookingStatus).toBe('awaiting_mechanic');
  return bookingId;
}
