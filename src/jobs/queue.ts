import { Queue } from 'bullmq';
import { isTest } from '../config/env';
import { logger } from '../config/logger';
import { getRedis } from '../config/redis';

/**
 * Background jobs. With Redis they go through a BullMQ queue (retries, survives restarts).
 * Without Redis (local dev, tests) they run in-process right after the request.
 */
export interface JobPayloads {
  push: { userId: string; title: string; body: string; data?: Record<string, string>; deliveryId?: string; broadcastId?: string };
  thumbnail: { mediaId: string };
  email: { to: string; subject: string; text: string; html?: string };
}
export type JobName = keyof JobPayloads;

export const QUEUE_NAME = 'pocketwrench';

type Handler<N extends JobName> = (data: JobPayloads[N]) => Promise<void>;
const handlers: { [N in JobName]?: Handler<N> } = {};

export function registerJobHandler<N extends JobName>(name: N, handler: Handler<N>) {
  (handlers as Record<string, unknown>)[name] = handler;
}

export async function runJob<N extends JobName>(name: N, data: JobPayloads[N]): Promise<void> {
  const handler = handlers[name] as Handler<N> | undefined;
  if (!handler) throw new Error(`No handler registered for job "${name}"`);
  await handler(data);
}

let queue: Queue | null = null;
function getQueue(): Queue | null {
  const connection = getRedis();
  if (!connection) return null;
  queue ??= new Queue(QUEUE_NAME, { connection });
  return queue;
}

export async function enqueue<N extends JobName>(name: N, data: JobPayloads[N]): Promise<void> {
  const q = getQueue();
  if (q) {
    await q.add(name, data, {
      attempts: 5,
      backoff: { type: 'exponential', delay: 5_000 },
      removeOnComplete: 1000,
      removeOnFail: 5000,
    });
    return;
  }
  if (isTest) return; // keep tests deterministic: no fire-and-forget side effects
  setImmediate(() => runJob(name, data).catch((err) => logger.error({ err, job: name }, 'Inline job failed')));
}

export async function closeQueue() {
  if (queue) await queue.close();
  queue = null;
}
