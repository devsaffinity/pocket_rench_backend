import type { Server as HttpServer } from 'node:http';
import { createAdapter } from '@socket.io/redis-adapter';
import { Server } from 'socket.io';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { createRedisConnection } from '../config/redis';
import { verifyAccessToken } from '../modules/auth/tokens';
import { assertParticipant, markConversationRead, sendMessage } from '../modules/chat/chat.service';
import { User } from '../modules/users/user.model';
import { ApiError } from '../utils/errors';
import { emitToUser, setIO, userRoom } from './emitter';

type Ack = (response: { ok: true; data?: unknown } | { ok: false; error: { code: string; message: string } }) => void;

function toAckError(err: unknown) {
  if (err instanceof ApiError) return { ok: false as const, error: { code: err.code, message: err.message } };
  logger.error({ err }, 'Socket handler failed');
  return { ok: false as const, error: { code: 'INTERNAL_ERROR', message: 'Something went wrong' } };
}

/**
 * Realtime chat. Connect with `io(API_URL, { auth: { token: accessToken } })`.
 * Server → client: message:new, conversation:read, typing, notification:new, payment:updated
 * Client → server: message:send, typing, conversation:read (see docs/SOCKETS.md)
 */
export function initSocket(httpServer: HttpServer) {
  const io = new Server(httpServer, {
    cors: { origin: env.CORS_ORIGINS.length && !env.CORS_ORIGINS.includes('*') ? env.CORS_ORIGINS : true },
    pingInterval: 25_000,
    pingTimeout: 20_000,
  });

  if (env.REDIS_URL) {
    io.adapter(createAdapter(createRedisConnection(), createRedisConnection()));
  }

  io.use(async (socket, next) => {
    const token = (socket.handshake.auth?.token as string | undefined) ?? (socket.handshake.query.token as string | undefined);
    const payload = token ? verifyAccessToken(token) : null;
    if (!payload) return next(new Error('UNAUTHORIZED'));
    const user = await User.findById(payload.sub).select('role status').lean();
    if (!user || user.status !== 'active') return next(new Error('UNAUTHORIZED'));
    socket.data.user = { id: String(user._id), role: user.role };
    next();
  });

  io.on('connection', (socket) => {
    const user = socket.data.user as { id: string; role: 'customer' | 'mechanic' | 'admin' };
    void socket.join(userRoom(user.id));

    socket.on('message:send', async (payload, ack?: Ack) => {
      try {
        const { conversationId, ...input } = payload ?? {};
        const message = await sendMessage(user.id, String(conversationId), input);
        ack?.({ ok: true, data: message });
      } catch (err) {
        ack?.(toAckError(err));
      }
    });

    socket.on('typing', async (payload: { conversationId?: string; isTyping?: boolean }) => {
      try {
        if (!payload?.conversationId) return;
        const { otherId } = await assertParticipant(user.id, payload.conversationId);
        emitToUser(otherId, 'typing', { conversationId: payload.conversationId, userId: user.id, isTyping: payload.isTyping !== false });
      } catch {
        /* ignore */
      }
    });

    socket.on('conversation:read', async (payload: { conversationId?: string }, ack?: Ack) => {
      try {
        await markConversationRead(user.id, String(payload?.conversationId));
        ack?.({ ok: true });
      } catch (err) {
        ack?.(toAckError(err));
      }
    });
  });

  setIO(io);
  return io;
}
