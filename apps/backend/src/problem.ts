import { STATUS_CODES } from 'node:http';
import type { FastifyError, FastifyInstance } from 'fastify';

/** An error the API reports as RFC 9457 Problem Details. */
export class Problem extends Error {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail?: string;

  constructor(status: number, slug: string, title: string, detail?: string) {
    super(title);
    this.name = 'Problem';
    this.type = `urn:rd-v2:problem:${slug}`;
    this.title = title;
    this.status = status;
    this.detail = detail;
  }
}

export const problemSchema = {
  $id: 'Problem',
  type: 'object',
  description: 'RFC 9457 Problem Details',
  required: ['type', 'title', 'status'],
  properties: {
    type: { type: 'string' },
    title: { type: 'string' },
    status: { type: 'integer' },
    detail: { type: 'string' },
    instance: { type: 'string' },
    correlationId: { type: 'string' },
  },
} as const;

/** A route's error response, for its schema. */
export const problemResponse = { content: { 'application/problem+json': { schema: { $ref: 'Problem#' } } } } as const;

/** The error responses of an authenticated route, for its schema. */
export const errorResponses = {
  400: problemResponse,
  401: problemResponse,
  403: problemResponse,
  404: problemResponse,
  409: problemResponse,
} as const;

export function registerProblemHandlers(app: FastifyInstance) {
  app.addSchema(problemSchema);

  app.setNotFoundHandler((request, reply) => {
    reply
      .code(404)
      .type('application/problem+json')
      .send({ type: 'about:blank', title: 'Not Found', status: 404, correlationId: request.id });
  });

  app.setErrorHandler((err: FastifyError | Problem, request, reply) => {
    let body: { type: string; title: string; status: number; detail?: string };
    if (err instanceof Problem) {
      body = { type: err.type, title: err.title, status: err.status, ...(err.detail ? { detail: err.detail } : {}) };
    } else if (err.validation) {
      body = { type: 'urn:rd-v2:problem:invalid-request', title: 'Invalid request', status: 400, detail: err.message };
    } else if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500) {
      body = { type: 'about:blank', title: STATUS_CODES[err.statusCode] ?? 'Bad Request', status: err.statusCode };
    } else {
      // Only the error category is logged: messages may carry forbidden data (spec §7.7).
      request.log.error({ errorCategory: err.code ?? err.name }, 'request failed');
      body = { type: 'about:blank', title: 'Internal Server Error', status: 500 };
    }
    reply
      .code(body.status)
      .type('application/problem+json')
      .send({ ...body, correlationId: request.id });
  });
}
