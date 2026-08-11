import Fastify, { type FastifyInstance } from 'fastify';
import swagger from '@fastify/swagger';
import { Type as T } from '@sinclair/typebox';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { Db } from '../db/client.ts';
import { commentRoutes } from './routes/comments.ts';
import { CapabilityDto, ErrorDto, PlatformEnum } from './schemas.ts';
import { CAPABILITIES, SUPPORTED_PLATFORMS } from '../platforms/registry.ts';
import type { Platform } from '../domain/types.ts';

export interface AppContext {
  db: Db;
  cursorSecret: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    workspaceId: string;
  }
}

export async function buildApp(ctx: AppContext): Promise<FastifyInstance> {
  const app = Fastify({ logger: { level: process.env['LOG_LEVEL'] ?? 'info' } })
    .withTypeProvider<TypeBoxTypeProvider>();

  await app.register(swagger, {
    openapi: {
      info: { title: 'Comments API', version: '1.0.0' },
      tags: [{ name: 'comments' }, { name: 'platforms' }],
    },
  });

  app.decorateRequest('workspaceId', '');

  // Seam, not an auth system. What matters is that no handler reaches the database before
  // a workspace is established.
  app.addHook('onRequest', async (req, reply) => {
    if (req.url.startsWith('/health') || req.url.startsWith('/openapi')) return;
    const ws = req.headers['x-workspace-id'];
    if (typeof ws !== 'string' || ws.length === 0) {
      return reply.code(401).send({
        error: { code: 'UNAUTHENTICATED', message: 'x-workspace-id header is required.' },
      });
    }
    req.workspaceId = ws;
  });

  app.setErrorHandler((error, req, reply) => {
    const err = error as { validation?: unknown; message?: string };
    if (err.validation) {
      return reply.code(400).send({
        error: { code: 'VALIDATION_FAILED', message: err.message ?? 'Invalid request.' },
      });
    }
    req.log.error({ err }, 'unhandled');
    return reply.code(500).send({ error: { code: 'INTERNAL', message: 'Unexpected error.' } });
  });

  app.get('/health', {
    schema: { response: { 200: T.Object({ status: T.String(), db: T.Boolean() }) } },
  }, async () => {
    let dbOk = true;
    try {
      await ctx.db.selectFrom('platform_registry').select('id').limit(1).execute();
    } catch {
      dbOk = false;
    }
    return { status: dbOk ? 'ok' : 'degraded', db: dbOk };
  });

  // Data, so a client can render correct limits instead of discovering them through 400s.
  app.get('/v1/platforms', {
    schema: {
      response: {
        200: T.Object({ supported: T.Array(PlatformEnum), all: T.Array(CapabilityDto) }),
      },
    },
  }, async () => ({
    supported: SUPPORTED_PLATFORMS,
    all: Object.values(CAPABILITIES),
  }));

  app.get('/v1/platforms/:platform/capabilities', {
    schema: {
      params: T.Object({ platform: PlatformEnum }),
      response: { 200: CapabilityDto, 404: ErrorDto },
    },
  }, async (req, reply) => {
    const caps = CAPABILITIES[req.params.platform as Platform];
    if (!caps) {
      return reply.code(404).send({
        error: { code: 'UNKNOWN_PLATFORM', message: 'No such platform.' },
      });
    }
    return reply.send(caps);
  });

  app.get('/openapi.json', async () => app.swagger());

  await app.register(commentRoutes, { ctx });

  return app;
}
