/** Standalone worker process (production): `npm run start:worker`. */
import { connectDb, disconnectDb } from './config/db';
import { logger } from './config/logger';
import { closeRedis } from './config/redis';
import { closeQueue } from './jobs/queue';
import { startWorker } from './jobs/worker';

async function main() {
  await connectDb();
  const worker = await startWorker();
  const shutdown = async () => {
    await worker.close();
    await closeQueue();
    await closeRedis();
    await disconnectDb();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

main().catch((err) => {
  logger.fatal({ err }, 'Worker failed to start');
  process.exit(1);
});
