import http from 'node:http';
import { createApp } from './app';
import { connectDb, disconnectDb } from './config/db';
import { env } from './config/env';
import { logger } from './config/logger';
import { closeRedis } from './config/redis';
import { closeQueue } from './jobs/queue';
import { startWorker, type RunningWorker } from './jobs/worker';
import { initSocket } from './realtime/socket';

async function main() {
  await connectDb();
  const app = createApp();
  const server = http.createServer(app);
  const io = initSocket(server);

  let worker: RunningWorker | null = null;
  if (env.RUN_WORKER_IN_API) worker = await startWorker();

  // ALB idle timeout is 60s; keep connections open slightly longer to avoid 502s.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  server.listen(env.PORT, () => {
    logger.info(`Pocket Wrench API listening on :${env.PORT} (docs: ${env.API_PUBLIC_URL}/docs)`);
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down');
    const force = setTimeout(() => process.exit(1), 25_000);
    force.unref();
    await new Promise<void>((resolve) => io.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await worker?.close();
    await closeQueue();
    await closeRedis();
    await disconnectDb();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('unhandledRejection', (err) => logger.error({ err }, 'Unhandled promise rejection'));
}

main().catch((err) => {
  logger.fatal({ err }, 'Failed to start');
  process.exit(1);
});
