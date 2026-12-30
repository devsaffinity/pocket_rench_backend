import { Router, type RequestHandler } from 'express';
import { authLimiter } from '../../middlewares/rateLimit';
import authRoutes from './auth.routes';
import { ensureAdminRoles } from './core/bootstrap';
import { conversationsRouter, mediaRouter, requestsRouter } from './marketplace.routes';
import insightsRoutes from './insights.routes';
import masterDataRoutes from './master-data.routes';
import {
  deferredRouter,
  earningsRouter,
  feedbackAdminRouter,
  notificationsAdminRouter,
  payoutsRouter,
  ticketsRouter,
  transactionsRouter,
} from './operations.routes';
import { mechanicsRouter, verificationsRouter } from './mechanics.routes';
import settingsRoutes from './settings.routes';
import shellRoutes from './shell.routes';
import { auditRouter, rolesRouter, teamRouter } from './team.routes';
import { disputesRouter, ratingsRouter, reportsRouter } from './trust.routes';
import usersRoutes from './users.routes';

/** Everything under /api/admin. Each module registers absolute paths on its own router. */
export function adminApi(): Router {
  const api = Router();
  const rolesReady: RequestHandler = (_req, _res, next) => {
    ensureAdminRoles().then(() => next(), next);
  };
  api.use(rolesReady);
  api.use(['/auth/login', '/auth/2fa/verify', '/auth/forgot-password', '/auth/reset-password', '/auth/accept-invite'], authLimiter);
  for (const r of [authRoutes, teamRouter, rolesRouter, auditRouter, shellRoutes, settingsRoutes, masterDataRoutes, usersRoutes, mechanicsRouter, verificationsRouter, requestsRouter, conversationsRouter, mediaRouter, reportsRouter, disputesRouter, ratingsRouter, transactionsRouter, payoutsRouter, earningsRouter, deferredRouter, ticketsRouter, feedbackAdminRouter, notificationsAdminRouter, insightsRoutes]) api.use(r.router);
  return api;
}
