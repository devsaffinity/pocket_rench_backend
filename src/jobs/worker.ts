import { Queue, Worker } from 'bullmq';
import { logger } from '../config/logger';
import { getRedis } from '../config/redis';
import { QUEUE_NAME, runJob, type JobName } from './queue';
import { runSweep } from './sweeper';

// Job handlers register themselves when their modules load.
import '../modules/media/media.service';
import '../modules/notifications/notifications.service';

const SWEEP_EVERY_MS = 60_000;

export interface RunningWorker {
  close(): Promise<void>;
}

/** Processes queued jobs (push, thumbnails, email) and runs the sweeper every minute. */
export async function startWorker(): Promise<RunningWorker> {
  const connection = getRedis();

  if (!connection) {
    // No Redis: jobs already run inline; just schedule the sweeper locally.
    const timer = setInterval(() => void runSweep(), SWEEP_EVERY_MS);
    logger.info('Worker started (in-process sweeper, no Redis)');
    return { close: async () => clearInterval(timer) };
  }

  const queue = new Queue(QUEUE_NAME, { connection });
  // One sweep per minute across the whole cluster.
  await queue.upsertJobScheduler('sweep', { every: SWEEP_EVERY_MS }, { name: 'sweep', data: {} });

  const worker = new Worker(
    QUEUE_NAME,
    async (job) => {
      if (job.name === 'sweep') return runSweep();
      return runJob(job.name as JobName, job.data);
    },
    { connection, concurrency: 10 },
  );
  worker.on('failed', (job, err) => logger.error({ err, job: job?.name, id: job?.id }, 'Job failed'));
  logger.info('Worker started (BullMQ)');

  return {
    close: async () => {
      await worker.close();
      await queue.close();
    },
  };
}
