import { z, type ZodType } from 'zod';
import { routeRegistry } from './router';

function toJsonSchema(schema: ZodType): Record<string, unknown> {
  try {
    return z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
  } catch {
    return { type: 'object' };
  }
}

function parametersFrom(schema: ZodType | undefined, location: 'query' | 'path') {
  if (!schema) return [];
  const json = toJsonSchema(schema) as {
    properties?: Record<string, Record<string, unknown>>;
    required?: string[];
  };
  return Object.entries(json.properties ?? {}).map(([name, prop]) => ({
    name,
    in: location,
    required: location === 'path' ? true : (json.required ?? []).includes(name) && !('default' in prop),
    schema: prop,
    ...(prop.description ? { description: prop.description } : {}),
  }));
}

/** Builds an OpenAPI 3.1 document from every route registered through createRouter(). */
export function buildOpenApiDocument(serverUrl: string) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of routeRegistry) {
    const path = route.path.replace(/:(\w+)/g, '{$1}');
    const { spec } = route;
    const operation: Record<string, unknown> = {
      tags: [route.tag],
      summary: spec.summary,
      ...(spec.description ? { description: spec.description } : {}),
      parameters: [...parametersFrom(spec.params, 'path'), ...parametersFrom(spec.query, 'query')],
      responses: {
        [String(spec.status ?? 200)]: { description: 'Success. Body: `{ success: true, data }`' },
        default: { description: 'Error. Body: `{ success: false, error: { code, message, details? } }`' },
      },
    };
    if (spec.body) {
      operation.requestBody = {
        required: true,
        content: { 'application/json': { schema: toJsonSchema(spec.body) } },
      };
    }
    if (spec.auth === true || Array.isArray(spec.auth)) {
      operation.security = [{ bearerAuth: [] }];
      if (Array.isArray(spec.auth)) {
        operation.description = `${spec.description ? spec.description + '\n\n' : ''}Roles: ${spec.auth.join(', ')}`;
      }
    }
    paths[path] = { ...(paths[path] ?? {}), [route.method]: operation };
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'Pocket Wrench API',
      version: '1.0.0',
      description:
        'REST API for the Pocket Wrench mobile apps. Amounts are integer cents (USD). ' +
        'Realtime chat uses Socket.IO on the same host (see docs/SOCKETS.md).',
    },
    servers: [{ url: serverUrl }],
    components: {
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    },
    paths,
  };
}
