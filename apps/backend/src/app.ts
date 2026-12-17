import { randomUUID } from 'node:crypto';
import swagger from '@fastify/swagger';
import Fastify, { type FastifyError, type FastifyRequest } from 'fastify';
import type pg from 'pg';
import { modulesFor, type Config } from './config.ts';
import { registerProblemHandlers } from './problem.ts';
import { productRoutes } from './products.ts';

export interface AppOptions {
  config: Config;
  pool: pg.Pool;
  /** Where log lines go; stdout when absent. */
  logStream?: { write(line: string): void };
}

export async function buildApp({ config, pool, logStream }: AppOptions) {
  const app = Fastify({
    logger: {
      level: config.logLevel,
      stream: logStream,
      // Allow-list only (spec §7.7): never the raw URL, headers, body or error message, which can carry forbidden data.
      serializers: {
        req: (req: FastifyRequest) => ({ method: req.method, route: req.routeOptions.url ?? 'unmatched' }),
        err: (err: FastifyError) => ({ type: err.code ?? err.name, message: '[redacted]', stack: '[redacted]' }),
      },
    },
    genReqId: () => randomUUID(),
  });
  registerProblemHandlers(app);
  await app.register(swagger, {
    openapi: { openapi: '3.1.0', info: { title: 'RD-v2 Organization backend', version: '1' } },
    // Shared schemas appear in components under their $id, such as Problem.
    refResolver: { buildLocalReference: (json, _baseUri, _fragment, i) => (json.$id as string) || `def-${i}` },
  });

  app.get('/v1/openapi.json', { schema: { hide: true } }, async () => app.swagger());

  app.get(
    '/v1/organization',
    {
      schema: {
        summary: 'This Organization: identity, role and enabled modules, all from configuration',
        response: {
          200: {
            type: 'object',
            required: ['id', 'name', 'role', 'modules'],
            properties: {
              id: { type: 'string' },
              name: { type: 'string' },
              role: { type: 'string', enum: ['bi', 'bank'] },
              modules: { type: 'array', items: { type: 'string' } },
            },
          },
        },
      },
    },
    async () => ({ ...config.organization, modules: modulesFor(config.organization.role) }),
  );
  app.register(productRoutes, { pool, role: config.organization.role });

  return app;
}
