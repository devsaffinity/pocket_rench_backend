import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { initSocket } from '../src/realtime/socket';
import { app, auth, api, bookAndPay, createCustomer, createRequest, createVerifiedMechanic, useDatabase } from './helpers';

useDatabase();

let server: http.Server;
let url: string;
const sockets: Socket[] = [];

beforeAll(async () => {
  server = http.createServer(app);
  initSocket(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  sockets.forEach((s) => s.disconnect());
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function open(token: string) {
  const s = connect(url, { auth: { token }, transports: ['websocket'], forceNew: true });
  sockets.push(s);
  return new Promise<Socket>((resolve, reject) => {
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
  });
}

const next = <T>(s: Socket, event: string) => new Promise<T>((resolve) => s.once(event, resolve));

describe('realtime chat', () => {
  it('rejects connections without a valid token', async () => {
    await expect(open('not-a-token')).rejects.toThrow('UNAUTHORIZED');
  });

  it('delivers messages, typing and read receipts between customer and mechanic', async () => {
    const mech = await createVerifiedMechanic();
    const customer = await createCustomer();
    const requestId = await createRequest(customer.token);

    const mSock = await open(mech.token);
    const cSock = await open(customer.token);

    // The mechanic gets the booking alert live
    const alert = next<{ type: string }>(mSock, 'notification:new');
    const bookingId = await bookAndPay(customer.token, mech.id, requestId);
    expect((await alert).type).toBe('booking_request');
    await api().post(`/api/v1/bookings/${bookingId}/accept`).set(auth(mech.token));

    const conv = (await api().get('/api/v1/conversations').set(auth(customer.token))).body.data.items[0];

    const typing = next<{ isTyping: boolean }>(mSock, 'typing');
    cSock.emit('typing', { conversationId: conv.id, isTyping: true });
    expect((await typing).isTyping).toBe(true);

    const received = next<{ text: string }>(mSock, 'message:new');
    const ack = await cSock.emitWithAck('message:send', { conversationId: conv.id, type: 'text', text: 'Hello over the socket', clientId: 'sock-1' });
    expect(ack.ok).toBe(true);
    expect((await received).text).toBe('Hello over the socket');

    const read = next<{ readerId: string }>(cSock, 'conversation:read');
    const readAck = await mSock.emitWithAck('conversation:read', { conversationId: conv.id });
    expect(readAck.ok).toBe(true);
    expect((await read).readerId).toBe(mech.id);

    // A stranger can't post into the conversation
    const stranger = await createCustomer();
    const sSock = await open(stranger.token);
    const denied = await sSock.emitWithAck('message:send', { conversationId: conv.id, type: 'text', text: 'hi' });
    expect(denied).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });
});
