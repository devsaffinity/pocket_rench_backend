import type { Server } from 'socket.io';

let io: Server | null = null;

export function setIO(server: Server | null) {
  io = server;
}

export const userRoom = (userId: string) => `user:${userId}`;

/** Sends a realtime event to every connected device of the user. No-op in the worker process. */
export function emitToUser(userId: string | { toString(): string }, event: string, payload: unknown) {
  io?.to(userRoom(String(userId))).emit(event, payload);
}
