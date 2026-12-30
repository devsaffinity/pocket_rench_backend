import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z, type ZodType } from 'zod';
import { parsePart } from '../../../core/router';
import type { AdminAuth } from '../../../core/types';
import { ApiError } from '../../../utils/errors';
import { requireAdmin, requirePermission } from './session';

type Schema = ZodType | undefined;
type Infer<T> = T extends ZodType ? z.output<T> : undefined;

export interface AdminContext<B extends Schema, Q extends Schema, P extends Schema> {
  req: Request;
  res: Response;
  body: Infer<B>;
  query: Infer<Q>;
  params: Infer<P>;
  admin: AdminAuth;
}

export interface AdminRouteSpec<B extends Schema, Q extends Schema, P extends Schema> {
  /** Public routes (login, invite) skip the session check. */
  public?: boolean;
  /** Any one of these permissions grants access. */
  permission?: string | string[];
  body?: B;
  query?: Q;
  params?: P;
  status?: number;
  raw?: boolean;
  handler: (ctx: AdminContext<B, Q, P>) => unknown;
}

/**
 * Admin panel router. Follows the admin client's contract: plain JSON responses
 * (no `{ success, data }` wrapper), cookie sessions and permission keys.
 */
export function createAdminRouter(basePath = '') {
  const router = Router();

  function add<B extends Schema, Q extends Schema, P extends Schema>(
    method: 'get' | 'post' | 'put' | 'patch' | 'delete',
    path: string,
    spec: AdminRouteSpec<B, Q, P>,
  ) {
    const chain: RequestHandler[] = [];
    if (!spec.public) {
      chain.push(requireAdmin);
      if (spec.permission) {
        chain.push(requirePermission(...(Array.isArray(spec.permission) ? spec.permission : [spec.permission])));
      }
    }
    chain.push(async (req, res) => {
      const ctx = {
        req,
        res,
        body: parsePart(spec.body, req.body, 'body'),
        query: parsePart(spec.query, req.query, 'query'),
        params: parsePart(spec.params, req.params, 'params'),
        get admin(): AdminAuth {
          if (!req.admin) throw ApiError.unauthorized();
          return req.admin;
        },
      } as AdminContext<B, Q, P>;
      const result = await spec.handler(ctx);
      if (spec.raw || res.headersSent) return;
      if (result === undefined) res.status(spec.status ?? 204).end();
      else res.status(spec.status ?? 200).json(result);
    });
    router[method](basePath + path, ...chain);
  }

  const define =
    (method: 'get' | 'post' | 'put' | 'patch' | 'delete') =>
    <B extends Schema = undefined, Q extends Schema = undefined, P extends Schema = undefined>(
      path: string,
      spec: AdminRouteSpec<B, Q, P>,
    ) =>
      add(method, path, spec);

  return {
    router,
    get: define('get'),
    post: define('post'),
    put: define('put'),
    patch: define('patch'),
    delete: define('delete'),
  };
}

export type AdminRouter = ReturnType<typeof createAdminRouter>;
