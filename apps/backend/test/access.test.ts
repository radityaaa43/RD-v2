import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startStack } from './stack.ts';

const publicRoutes = new Set(['POST /v1/session', 'GET /v1/organization']);

/** Every operation the API documents, with path parameters filled in. */
async function documentedRoutes(stack: Awaited<ReturnType<typeof startStack>>) {
  const doc = (await stack.app.inject({ method: 'GET', url: '/v1/openapi.json' })).json();
  return Object.entries(doc.paths as Record<string, object>).flatMap(([path, item]) =>
    Object.keys(item).map((method) => ({
      route: `${method.toUpperCase()} ${path}`,
      method: method.toUpperCase() as 'GET' | 'POST' | 'PUT' | 'DELETE',
      url: path.replace(/\{[^}]+\}/g, randomUUID()),
    })),
  );
}

describe.each(['bi', 'bank'] as const)('backend RBAC on the %s stack', (role) => {
  let stack: Awaited<ReturnType<typeof startStack>>;
  let routes: Awaited<ReturnType<typeof documentedRoutes>>;
  beforeAll(async () => {
    stack = await startStack(role);
    routes = await documentedRoutes(stack);
  });
  afterAll(() => stack.stop());

  it('refuses an anonymous caller on every endpoint but sign-in and the Organization identity', async () => {
    expect(routes.length).toBeGreaterThan(5);
    for (const { route, method, url } of routes) {
      const res = await stack.app.inject({ method, url, payload: method === 'GET' ? undefined : {} });
      expect(`${route} ${res.statusCode}`).toBe(`${route} ${publicRoutes.has(route) ? res.statusCode : 401}`);
    }
  });
});

describe('Bank Viewer/Auditor', () => {
  let stack: Awaited<ReturnType<typeof startStack>>;
  beforeAll(async () => {
    stack = await startStack('bank');
  });
  afterAll(() => stack.stop());

  it('is refused on every write endpoint except its own sign-in and sign-out', async () => {
    const viewer = await stack.signIn('bank.viewer');
    const writes = (await documentedRoutes(stack)).filter(
      (r) => r.method !== 'GET' && r.route !== 'POST /v1/session' && r.route !== 'DELETE /v1/session',
    );

    expect(writes.length).toBeGreaterThan(3);
    for (const { route, method, url } of writes) {
      const res = await stack.app.inject({ method, url, ...viewer, payload: {} });
      expect(`${route} ${res.statusCode}`).toBe(`${route} 403`);
    }
  });
});

describe('Issuer Representative', () => {
  let stack: Awaited<ReturnType<typeof startStack>>;
  beforeAll(async () => {
    stack = await startStack('bi');
  });
  afterAll(() => stack.stop());

  // Spec §6.5: issuer approvals only; it never prepares or changes terms, and moves no asset.
  const issuerDecisions = new Set([
    'POST /v1/session',
    'DELETE /v1/session',
    'POST /v1/series/{id}/issuer-approve',
    'POST /v1/series/{id}/reject',
    'POST /v1/redemption-events/{id}/issuer-approve',
    'POST /v1/redemption-events/{id}/reject',
    'POST /v1/retirements/{id}/issuer-approve',
    'POST /v1/retirements/{id}/reject',
  ]);

  it('is refused on every write endpoint but its own sign-in and sign-out and the issuer decisions on terms', async () => {
    const issuer = await stack.signIn('bi.issuer-rep');
    const writes = (await documentedRoutes(stack)).filter((r) => r.method !== 'GET' && !issuerDecisions.has(r.route));

    expect(writes.some((r) => r.route === 'POST /v1/series/{id}/terms')).toBe(true);
    for (const { route, method, url } of writes) {
      const res = await stack.app.inject({ method, url, ...issuer, payload: {} });
      expect(`${route} ${res.statusCode}`).toBe(`${route} 403`);
    }
  });
});
