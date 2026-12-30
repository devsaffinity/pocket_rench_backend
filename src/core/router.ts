import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z, type ZodType } from 'zod';
import { authenticate, requireRole } from '../middlewares/auth';
import { ApiError } from '../utils/errors';
import type { AuthUser, Role } from './types';

export type HttpMethod = 'get' | 'post' | 'put' | 'patch' | 'delete';
type Schema = ZodType | undefined;
type Infer<T> = T extends ZodType ? z.output<T> : undefined;

export interface RouteContext<B extends Schema, Q extends Schema, P extends Schema> {
  req: Request;
  res: Response;
  body: Infer<B>;
  query: Infer<Q>;
  params: Infer<P>;
  /** The signed-in user. Throws 401 when the route is public and nobody is signed in. */
  user: AuthUser;
  /** The signed-in user on public routes that also accept a token, or undefined. */
  optionalUser?: AuthUser;
}

export interface RouteSpec<B extends Schema, Q extends Schema, P extends Schema> {
  summary: string;
  description?: string;
  /** true = any signed-in user; array = only these roles; 'optional' = token parsed if present. */
  auth?: boolean | 'optional' | Role[];
  body?: B;
  query?: Q;
  params?: P;
  status?: number;
  middlewares?: RequestHandler[];
  /** The handler writes the response itself (files, redirects). */
  raw?: boolean;
  handler: (ctx: RouteContext<B, Q, P>) => unknown;
}

export interface RegisteredRoute {
  method: HttpMethod;
  path: string;
  tag: string;
  spec: RouteSpec<Schema, Schema, Schema>;
}

export const routeRegistry: RegisteredRoute[] = [];

function formatIssues(error: z.ZodError) {
  return error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
}

export function parsePart(schema: Schema, value: unknown, part: string) {
  if (!schema) return undefined;
  const result = schema.safeParse(value ?? {});
  if (!result.success) {
    const issues = formatIssues(result.error);
    throw ApiError.unprocessable(
      issues[0] ? `${issues[0].path || part}: ${issues[0].message}` : `Invalid ${part}`,
      'VALIDATION_ERROR',
      issues.map((i) => ({ ...i, in: part })),
    );
  }
  return result.data;
}

/**
 * Small wrapper around express.Router: validates input with zod, enforces auth,
 * wraps the result as `{ success: true, data }`, and records every route for the OpenAPI docs.
 */
export function createRouter(basePath: string, tag: string) {
  const router = Router();

  function add<B extends Schema, Q extends Schema, P extends Schema>(
    method: HttpMethod,
    path: string,
    spec: RouteSpec<B, Q, P>,
  ) {
    routeRegistry.push({
      method,
      path: (basePath + path).replace(/\/$/, '') || '/',
      tag,
      spec: spec as unknown as RouteSpec<Schema, Schema, Schema>,
    });

    const chain: RequestHandler[] = [];
    if (spec.auth === 'optional') chain.push(authenticate({ optional: true }));
    else if (spec.auth) {
      chain.push(authenticate());
      if (Array.isArray(spec.auth)) chain.push(requireRole(...spec.auth));
    }
    if (spec.middlewares) chain.push(...spec.middlewares);

    chain.push(async (req, res) => {
      const ctx = {
        req,
        res,
        body: parsePart(spec.body, req.body, 'body'),
        query: parsePart(spec.query, req.query, 'query'),
        params: parsePart(spec.params, req.params, 'params'),
        optionalUser: req.auth,
        get user(): AuthUser {
          if (!req.auth) throw ApiError.unauthorized();
          return req.auth;
        },
      } as RouteContext<B, Q, P>;

      const result = await spec.handler(ctx);
      if (spec.raw || res.headersSent) return;
      res.status(spec.status ?? 200).json({ success: true, data: result ?? null });
    });

    router[method](path, ...chain);
  }

  return {
    basePath,
    router,
    get: <B extends Schema = undefined, Q extends Schema = undefined, P extends Schema = undefined>(
      path: string,
      spec: RouteSpec<B, Q, P>,
    ) => add('get', path, spec),
    post: <B extends Schema = undefined, Q extends Schema = undefined, P extends Schema = undefined>(
      path: string,
      spec: RouteSpec<B, Q, P>,
    ) => add('post', path, spec),
    put: <B extends Schema = undefined, Q extends Schema = undefined, P extends Schema = undefined>(
      path: string,
      spec: RouteSpec<B, Q, P>,
    ) => add('put', path, spec),
    patch: <B extends Schema = undefined, Q extends Schema = undefined, P extends Schema = undefined>(
      path: string,
      spec: RouteSpec<B, Q, P>,
    ) => add('patch', path, spec),
    delete: <B extends Schema = undefined, Q extends Schema = undefined, P extends Schema = undefined>(
      path: string,
      spec: RouteSpec<B, Q, P>,
    ) => add('delete', path, spec),
  };
}

export type AppRouter = ReturnType<typeof createRouter>;
