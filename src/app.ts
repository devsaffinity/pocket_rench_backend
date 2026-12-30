import path from 'node:path';
import compression from 'compression';
import cors from 'cors';
import express, { Router } from 'express';
import helmet from 'helmet';
import mongoose from 'mongoose';
import { pinoHttp } from 'pino-http';
import swaggerUi from 'swagger-ui-express';
import { env, isProd, isTest } from './config/env';
import { logger } from './config/logger';
import { buildOpenApiDocument } from './core/openapi';
import type { AppRouter } from './core/router';
import { errorHandler, notFoundHandler } from './middlewares/error';
import { globalLimiter } from './middlewares/rateLimit';
import { sanitizeBody } from './middlewares/sanitize';
import { adminApi } from './modules/admin';
import authRoutes from './modules/auth/auth.routes';
import { bookingsRouter, mechanicBookingsRouter } from './modules/bookings/bookings.routes';
import catalogRoutes from './modules/catalog/catalog.routes';
import chatRoutes from './modules/chat/chat.routes';
import mediaRoutes from './modules/media/media.routes';
import { mechanicsMeRouter, mechanicsPublicRouter, savedSearchRouter } from './modules/mechanics/mechanics.routes';
import notificationRoutes from './modules/notifications/notifications.routes';
import { paymentMethodsRouter, paymentsRouter } from './modules/payments/payments.routes';
import { webhookRouter } from './modules/payments/webhooks';
import { earningsRouter, payoutsRouter } from './modules/payouts/payouts.routes';
import refundRoutes from './modules/refunds/refunds.routes';
import reportRoutes from './modules/reports/reports.routes';
import requestRoutes from './modules/requests/requests.routes';
import supportRoutes from './modules/support/support.routes';
import devRoutes from './modules/system/dev.routes';
import { configRouter, feedbackRouter } from './modules/system/system.routes';
import userRoutes from './modules/users/users.routes';

export function createApp() {
  const app = express();
  app.set('trust proxy', 1); // behind the AWS load balancer
  app.disable('x-powered-by');

  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.use(cors({ origin: env.CORS_ORIGINS.length && !env.CORS_ORIGINS.includes('*') ? env.CORS_ORIGINS : true }));
  app.use(compression());
  if (!isTest) app.use(pinoHttp({ logger, autoLogging: { ignore: (req) => req.url === '/health' } }));

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });
  app.get('/ready', (_req, res) => {
    const ready = mongoose.connection.readyState === 1;
    res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'starting' });
  });

  // Stripe webhooks need the raw body, so they are mounted before the JSON parser.
  app.use('/api/v1/webhooks', webhookRouter());

  app.use(express.json({ limit: '1mb' }));
  app.use(sanitizeBody);

  const routers: AppRouter[] = [
    authRoutes,
    userRoutes,
    catalogRoutes,
    mediaRoutes,
    mechanicsMeRouter, // must come before /mechanics/:id
    mechanicsPublicRouter,
    savedSearchRouter,
    requestRoutes,
    bookingsRouter,
    mechanicBookingsRouter,
    chatRoutes,
    notificationRoutes,
    paymentsRouter,
    paymentMethodsRouter,
    refundRoutes,
    earningsRouter,
    payoutsRouter,
    configRouter,
    feedbackRouter,
    reportRoutes,
    supportRoutes,
    ...(isProd ? [] : [devRoutes]),
  ];
  const api = Router();
  api.use(globalLimiter);
  for (const r of routers) api.use(r.basePath, r.router);
  app.use('/api/v1', api);
  app.use('/api/admin', adminApi());

  const openapi = buildOpenApiDocument(`${env.API_PUBLIC_URL}/api/v1`);
  app.get('/openapi.json', (_req, res) => {
    res.json(openapi);
  });
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openapi, { customSiteTitle: 'Pocket Wrench API' }));

  if (env.STORAGE_DRIVER === 'local') {
    app.use('/uploads', express.static(path.resolve(env.LOCAL_UPLOAD_DIR), { maxAge: '1h' }));
  }

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
