import type { FastifyError, FastifyRequest } from 'fastify';

/** Logger options of every listener of this backend. */
export const loggerOptions = (level: string, stream?: { write(line: string): void }) => ({
  level,
  stream,
  // Allow-list only (spec §7.7): never the raw URL, headers, body or error message, which can carry forbidden data.
  serializers: {
    req: (req: FastifyRequest) => ({ method: req.method, route: req.routeOptions.url ?? 'unmatched' }),
    err: (err: FastifyError) => ({ type: err.code ?? err.name, message: '[redacted]', stack: '[redacted]' }),
  },
});
