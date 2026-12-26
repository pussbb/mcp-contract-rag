import type { FastifyInstance } from 'fastify';
import { GraphQLError } from 'graphql';
import mercurius from 'mercurius';
import { authenticate } from '../auth/authenticate.js';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import { AppError } from '../errors.js';
import type { Context } from '../graphql/context.js';
import { schema } from '../graphql/schema.js';

/** Shows an AppError with its code; anything else becomes INTERNAL without details. */
export function toClientError(error: GraphQLError): GraphQLError {
  const cause = error.originalError;
  if (!cause || cause instanceof GraphQLError) return error;
  const known = cause instanceof AppError;
  return new GraphQLError(known ? cause.message : 'Internal server error', {
    path: error.path,
    extensions: { code: known ? cause.code : 'INTERNAL' },
  });
}

/** Serves the Pothos schema at `POST /graphql`. */
export async function registerGraphql(app: FastifyInstance, config: Config, db: Db): Promise<void> {
  await app.register(mercurius, {
    schema,
    graphiql: config.NODE_ENV === 'development',
    context: async (request): Promise<Context> => ({
      db,
      rules: { loanDays: config.LOAN_DAYS, maxOpenLoans: config.MAX_OPEN_LOANS },
      currentMember: await authenticate(db, request.headers.authorization),
    }),
    errorFormatter: (result) => ({
      statusCode: 200,
      response: { data: result.data ?? null, errors: (result.errors ?? []).map((e) => toClientError(e as GraphQLError)) },
    }),
  });
}
