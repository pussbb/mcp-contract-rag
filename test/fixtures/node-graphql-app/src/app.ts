import Fastify, { type FastifyInstance } from 'fastify';
import type { Config } from './config.js';
import type { Db } from './db/index.js';
import { registerGraphql } from './plugins/graphql.js';
import { registerHealth } from './routes/health.js';

/** The Fastify app with all plugins and routes, not listening yet. */
export async function buildApp(config: Config, db: Db): Promise<FastifyInstance> {
  const app = Fastify({ logger: config.NODE_ENV !== 'test' });
  registerHealth(app, db);
  await registerGraphql(app, config, db);
  return app;
}
