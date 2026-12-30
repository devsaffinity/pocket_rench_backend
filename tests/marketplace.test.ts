import { describe, expect, it } from 'vitest';
import { LedgerEntry } from '../src/modules/payouts/ledger.model';
import {
  api,
  auth,
  bookAndPay,
  cityId,
  createCustomer,
  createRequest,
  createVerifiedMechanic,
  standardServiceId,
  uploadFile,
  useDatabase,
} from './helpers';

useDatabase();

describe('full marketplace flow', () => {
  it('mechanic onboards → customer finds, books, pays, chats, resolves → mechanic gets paid', async () => {
    // ── Mechanic onboarding + verification
    const mech = await createVerifiedMechanic('dallas-tx');
    const mh = auth(mech.token);

    // Unverified mechanics are not searchable; verified one is
    await createVerifiedMechanic('seattle-wa', 'Far Away');

    // Mechanic publishes "20% off first question" on the standard tier
    const serviceId = await standardServiceId(mech.id);
    const offer = await api()
      .post('/api/v1/mechanics/me/offers')
      .set(mh)
      .send({ type: 'percent', title: '20% off your first question', percentOff: 20, serviceIds: [serviceId], audience: 'new_customers' });
    expect(offer.status, JSON.stringify(offer.body)).toBe(201);
    expect(offer.body.data.status).toBe('active');

    // Bundle offers are not available yet (waiting on client)
    const bundle = await api()
      .post('/api/v1/mechanics/me/offers')
      .set(mh)
      .send({ type: 'bundle', title: 'Bundle', serviceIds: [serviceId] });
    expect(bundle.body.error.code).toBe('FEATURE_NOT_AVAILABLE');

    // ── Customer searches near Plano (~30 km from Dallas)
    const customer = await createCustomer('plano-tx');
    const ch = auth(customer.token);
    const near = await api().get('/api/v1/mechanics?nearMe=true&radiusMiles=40&specialties=diagnostics').set(ch);
    expect(near.status, JSON.stringify(near.body)).toBe(200);
    expect(near.body.data.items.map((i: { id: string }) => i.id)).toEqual([mech.id]);
    expect(near.body.data.items[0].offer.badge).toBe('20% off');
    expect(near.body.data.items[0].distanceMiles).toBeGreaterThan(10);

    const byText = await api().get('/api/v1/mechanics?q=king').set(ch);
    expect(byText.body.data.items[0].id).toBe(mech.id);

    // Public profile shows the discounted price this customer would pay; video is not bookable yet
    const profile = await api().get(`/api/v1/mechanics/${mech.id}`).set(ch);
    const standard = profile.body.data.services.find((s: { kind: string }) => s.kind === 'standard');
    expect(standard.discountedPriceCents).toBe(8000);
    expect(profile.body.data.services.find((s: { kind: string }) => s.kind === 'video').bookable).toBe(false);
    expect(profile.body.data.city).toBe('Dallas, TX');

    // ── Customer creates a support request with a photo
    const photo = await uploadFile(customer.token, 'request_attachment');
    const requestId = await createRequest(customer.token, [photo]);

    // Mechanic can't see it yet (not sent to them)
    expect((await api().get(`/api/v1/requests/${requestId}`).set(mh)).status).toBe(404);

    // ── Quote & checkout: $100 − 20% + 5% fee = $84
    const quote = await api().post('/api/v1/bookings/quote').set(ch).send({ mechanicId: mech.id, serviceId });
    expect(quote.body.data.pricing.totalCents).toBe(8400);

    const videoId = profile.body.data.services.find((s: { kind: string }) => s.kind === 'video').id;
    const video = await api().post('/api/v1/bookings').set(ch).send({ mechanicId: mech.id, serviceId: videoId, requestId });
    expect(video.body.error.code).toBe('FEATURE_NOT_AVAILABLE');

    const bookingId = await bookAndPay(customer.token, mech.id, requestId);

    // Request is now in progress; a second booking on it is refused
    const again = await api().post('/api/v1/bookings').set(ch).send({ mechanicId: mech.id, serviceId, requestId });
    expect(again.body.error.code).toBe('REQUEST_NOT_OPEN');

    // ── Mechanic sees it on the dashboard and accepts
    const dash = await api().get('/api/v1/mechanic/dashboard').set(mh);
    expect(dash.body.data.pendingRequests[0].id).toBe(bookingId);
    expect((await api().get(`/api/v1/requests/${requestId}`).set(mh)).status).toBe(200);

    const accept = await api().post(`/api/v1/bookings/${bookingId}/accept`).set(mh);
    expect(accept.body.data.status).toBe('active');

    // ── Chat both ways (+ dedupe by clientId)
    const convs = await api().get('/api/v1/conversations').set(ch);
    const convId = convs.body.data.items[0].id;
    expect(convs.body.data.items[0].request.title).toBe('Engine overheating at idle');

    const send = (token: string, body: object) =>
      api().post(`/api/v1/conversations/${convId}/messages`).set(auth(token)).send(body);
    const m1 = await send(customer.token, { type: 'text', text: 'Hi Mike, it overheats after 10 minutes.', clientId: 'c-1' });
    expect(m1.status).toBe(201);
    const m1dup = await send(customer.token, { type: 'text', text: 'Hi Mike, it overheats after 10 minutes.', clientId: 'c-1' });
    expect(m1dup.body.data.id).toBe(m1.body.data.id);
    const chatPhoto = await uploadFile(customer.token, 'chat');
    expect((await send(customer.token, { type: 'image', mediaId: chatPhoto })).status).toBe(201);
    expect((await send(mech.token, { type: 'text', text: 'Can you send a video while idling?' })).status).toBe(201);

    const mechConvs = await api().get('/api/v1/conversations').set(mh);
    expect(mechConvs.body.data.items[0].unreadCount).toBe(2);
    await api().post(`/api/v1/conversations/${convId}/read`).set(mh);
    const msgs = await api().get(`/api/v1/conversations/${convId}/messages?limit=10`).set(mh);
    expect(msgs.body.data.items[0].text).toBe('Can you send a video while idling?');
    const gallery = await api().get(`/api/v1/requests/${requestId}/media`).set(ch);
    expect(gallery.body.data).toHaveLength(2);

    // ── Customer resolves + marks helpful
    const resolved = await api().post(`/api/v1/requests/${requestId}/resolve`).set(ch);
    expect(resolved.body.data.status).toBe('resolved');
    const review = await api().post(`/api/v1/bookings/${bookingId}/review`).set(ch).send({ helpful: true, rating: 5 });
    expect(review.status).toBe(200);

    // Earnings: $68 pending (released 3 days after resolution)
    let earnings = await api().get('/api/v1/earnings').set(mh);
    expect(earnings.body.data.pendingCents).toBe(6800);
    expect(earnings.body.data.payoutsPaused).toBe(true);

    // Release date passes → no payout account yet → kept as available ("payouts on hold")
    await api().post('/api/v1/dev/time-travel').send({ bookingId });
    expect((await LedgerEntry.findOne({ bookingId }).lean())!.status).toBe('available');

    // Mechanic sets up payouts (mock Stripe Connect) → available earnings are transferred
    const onboarding = await api().post('/api/v1/payouts/account/onboarding').set(mh).send({});
    const landing = new URL(onboarding.body.data.onboardingUrl);
    await api().get(landing.pathname + landing.search);
    const account = await api().get('/api/v1/payouts/account').set(mh);
    expect(account.body.data.status).toBe('active');
    expect((await LedgerEntry.findOne({ bookingId }).lean())!.status).toBe('transferred');

    earnings = await api().get('/api/v1/earnings').set(mh);
    expect(earnings.body.data.recentActivity[0]).toMatchObject({ amountCents: 6800, status: 'released' });

    const pub = await api().get(`/api/v1/mechanics/${mech.id}`);
    expect(pub.body.data.activity.requestsHelped).toBe(1);
    expect(pub.body.data.activity.helpfulRatings).toBe(1);

    // Customer's payment history + receipt
    const history = await api().get('/api/v1/payments').set(ch);
    expect(history.body.data.items[0]).toMatchObject({ amountCents: 8400, status: 'paid' });
    const receipt = await api().get(`/api/v1/payments/${history.body.data.items[0].id}`).set(ch);
    expect(receipt.body.data.receiptNo).toMatch(/^PW-\d{4}-\d{6}$/);
    expect(receipt.body.data.breakdown).toMatchObject({ servicePriceCents: 10000, serviceFeeCents: 400, totalCents: 8400 });
    const pdf = await api().get(`/api/v1/payments/${history.body.data.items[0].id}/receipt.pdf`).set(ch);
    expect(pdf.headers['content-type']).toBe('application/pdf');

    // Second booking: the "new customers only" offer no longer applies
    const q2 = await api().post('/api/v1/bookings/quote').set(ch).send({ mechanicId: mech.id, serviceId });
    expect(q2.body.data.pricing.totalCents).toBe(10500);

    // Notifications were created for the mechanic
    const alerts = await api().get('/api/v1/notifications').set(mh);
    const types = alerts.body.data.items.map((n: { type: string }) => n.type);
    expect(types).toEqual(expect.arrayContaining(['booking_request', 'request_resolved', 'marked_helpful', 'verification_update']));
  });

  it('declined and expired bookings are refunded in full and the request reopens', async () => {
    const mech = await createVerifiedMechanic('dallas-tx', 'Decliner');
    const customer = await createCustomer();
    const ch = auth(customer.token);
    const requestId = await createRequest(customer.token);

    const b1 = await bookAndPay(customer.token, mech.id, requestId);
    const declined = await api().post(`/api/v1/bookings/${b1}/decline`).set(auth(mech.token)).send({ reason: 'Not my area' });
    expect(declined.body.data).toMatchObject({ status: 'declined', refundStatus: 'full' });
    expect((await api().get(`/api/v1/requests/${requestId}`).set(ch)).body.data.status).toBe('open');

    const b2 = await bookAndPay(customer.token, mech.id, requestId);
    const sweep = await api().post('/api/v1/dev/time-travel').send({ bookingId: b2 });
    expect(sweep.body.data.expiredBookings).toBe(1);
    const b2res = await api().get(`/api/v1/bookings/${b2}`).set(ch);
    expect(b2res.body.data).toMatchObject({ status: 'expired', refundStatus: 'full' });
    const late = await api().post(`/api/v1/bookings/${b2}/accept`).set(auth(mech.token));
    expect(late.status).toBe(409);

    const history = await api().get('/api/v1/payments?tab=refunds').set(ch);
    expect(history.body.data.items).toHaveLength(2);
    expect(history.body.data.items.every((p: { status: string }) => p.status === 'refunded')).toBe(true);
  });

  it('refund request holds the earning, then a partial approval reduces it', async () => {
    const mech = await createVerifiedMechanic('dallas-tx', 'Refundee');
    const customer = await createCustomer();
    const ch = auth(customer.token);
    const requestId = await createRequest(customer.token);
    const bookingId = await bookAndPay(customer.token, mech.id, requestId);
    await api().post(`/api/v1/bookings/${bookingId}/accept`).set(auth(mech.token));
    await api().post(`/api/v1/requests/${requestId}/resolve`).set(ch);

    const evidence = await uploadFile(customer.token, 'refund_evidence');
    const created = await api()
      .post('/api/v1/refunds')
      .set(ch)
      .send({
        bookingId,
        reason: 'problem_not_resolved',
        amountType: 'partial',
        amountCents: 4200,
        details: 'The fan advice did not fix it and the truck still overheats.',
        evidenceMediaIds: [evidence],
      });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data.caseNo).toMatch(/^DSP-\d{4}$/);
    expect((await LedgerEntry.findOne({ bookingId }).lean())!.status).toBe('on_hold');

    const dup = await api()
      .post('/api/v1/refunds')
      .set(ch)
      .send({ bookingId, reason: 'other', amountType: 'full', details: 'Trying to open a second case' });
    expect(dup.body.error.code).toBe('REFUND_ALREADY_OPEN');

    const respond = await api()
      .post(`/api/v1/refunds/${created.body.data.id}/respond`)
      .set(auth(mech.token))
      .send({ message: 'I followed up twice with no reply.' });
    expect(respond.body.data.mechanicResponse.message).toBeTruthy();

    // No offer here: customer paid $105, mechanic nets $85. Approving $42 (40%) removes 40% of the earning.
    const decided = await api().post(`/api/v1/dev/refunds/${created.body.data.id}/decision`).send({ approve: true });
    expect(decided.body.data).toMatchObject({ status: 'approved', approvedCents: 4200 });
    const entry = (await LedgerEntry.findOne({ bookingId }).lean())!;
    expect(entry.amountCents).toBe(5100);
    expect(entry.status).toBe('pending');

    const receipt = await api().get(`/api/v1/payments/${decided.body.data.payment.id}`).set(ch);
    expect(receipt.body.data).toMatchObject({ status: 'partially_refunded', refundedCents: 4200, netChargedCents: 6300 });
  });

  it('enforces roles and ownership', async () => {
    const customer = await createCustomer();
    const other = await createCustomer();
    const requestId = await createRequest(customer.token);
    expect((await api().get(`/api/v1/requests/${requestId}`).set(auth(other.token))).status).toBe(404);
    expect((await api().get('/api/v1/earnings').set(auth(customer.token))).status).toBe(403);
    expect((await api().get('/api/v1/requests')).status).toBe(401);
    const badCity = await api().post('/api/v1/users/me/onboarding').set(auth(customer.token)).send({ cityId: 'nope' });
    expect(badCity.status).toBe(422);
    expect(await cityId('dallas-tx')).toBeTruthy();
  });
});
