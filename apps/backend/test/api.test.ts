import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startStack, type Session } from './stack.ts';

describe('BI stack', () => {
  let stack: Awaited<ReturnType<typeof startStack>>;
  let operator: Session;
  beforeAll(async () => {
    stack = await startStack('bi');
    operator = await stack.signIn('bi.operator');
  });
  afterAll(() => stack.stop());

  it('reports the Organization identity and role from configuration, with BI-only modules on', async () => {
    const res = await stack.app.inject({ method: 'GET', url: '/v1/organization' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: 'bi', name: 'Bank Indonesia', role: 'bi', modules: ['product-series', 'mock-rtgs', 'business-calendar', 'mock-detp', 'rd-policy'] });
  });

  it('lists Products in pages linked by an opaque cursor', async () => {
    await stack.pool.query(
      `INSERT INTO product (name, created_at, preset, asset_template, contract_module, configuration, maker_id)
       SELECT name, created_at::timestamptz, 'SRBI', 'fixed-income-bond', 'discount-module/1.0.0', '{}', (SELECT id FROM app_user LIMIT 1)
         FROM (VALUES ('SRBI', '2026-12-01T00:00:00Z'), ('SRBI B', '2026-12-02T00:00:00Z'), ('SRBI C', '2026-12-03T00:00:00Z')) AS p (name, created_at)`,
    );

    const first = await stack.app.inject({ method: 'GET', url: '/v1/products?limit=2', cookies: operator.cookies });
    expect(first.statusCode).toBe(200);
    const page1 = first.json();
    expect(page1.items.map((p: { name: string }) => p.name)).toEqual(['SRBI', 'SRBI B']);
    expect(page1.items[0]).toMatchObject({ id: expect.any(String), name: 'SRBI', createdAt: '2026-12-01T00:00:00.000Z' });
    expect(page1.nextCursor).toEqual(expect.any(String));

    const second = await stack.app.inject({
      method: 'GET',
      url: `/v1/products?limit=2&cursor=${page1.nextCursor}`,
      cookies: operator.cookies,
    });
    expect(second.json()).toEqual({ items: [expect.objectContaining({ name: 'SRBI C' })], nextCursor: null });
  });

  it.each([
    ['not a cursor', 'not-a-cursor'],
    ['a forged cursor', Buffer.from('["yesterday","not-a-uuid"]').toString('base64url')],
  ])('rejects %s with a Problem Details 400', async (_, cursor) => {
    const res = await stack.app.inject({ method: 'GET', url: `/v1/products?cursor=${cursor}`, cookies: operator.cookies });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ type: 'urn:rd-v2:problem:invalid-cursor', status: 400 });
  });

  it('rejects an out-of-range limit with a Problem Details 400', async () => {
    const res = await stack.app.inject({ method: 'GET', url: '/v1/products?limit=0', cookies: operator.cookies });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ type: 'urn:rd-v2:problem:invalid-request', status: 400 });
  });

  it('answers an unknown route with a Problem Details 404 carrying a correlation id', async () => {
    const res = await stack.app.inject({ method: 'GET', url: '/v1/nothing-here' });

    expect(res.statusCode).toBe(404);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(res.json()).toEqual({ type: 'about:blank', title: 'Not Found', status: 404, correlationId: expect.any(String) });
  });

  it('describes its API in an OpenAPI 3.1 document, every path under /v1', async () => {
    const res = await stack.app.inject({ method: 'GET', url: '/v1/openapi.json' });

    expect(res.statusCode).toBe(200);
    const doc = res.json();
    expect(doc.openapi).toMatch(/^3\.1\./);
    expect(Object.keys(doc.paths)).toEqual(expect.arrayContaining(['/v1/organization', '/v1/products']));
    expect(Object.keys(doc.paths).every((p) => p.startsWith('/v1/'))).toBe(true);
    expect(doc.paths['/v1/products'].get.responses['403'].content['application/problem+json'].schema).toEqual({
      $ref: '#/components/schemas/Problem',
    });
  });
});

describe('bank stack', () => {
  let stack: Awaited<ReturnType<typeof startStack>>;
  beforeAll(async () => {
    stack = await startStack('bank');
  });
  afterAll(() => stack.stop());

  it('reports its own identity with no BI-only modules', async () => {
    const res = await stack.app.inject({ method: 'GET', url: '/v1/organization' });

    expect(res.json()).toEqual({ id: 'bri', name: 'Bank BRI', role: 'bank', modules: [] });
  });

  it('refuses a BI-only module with a Problem Details 403', async () => {
    const operator = await stack.signIn('bank.operator');

    const res = await stack.app.inject({ method: 'GET', url: '/v1/products', cookies: operator.cookies });

    expect(res.statusCode).toBe(403);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(res.json()).toMatchObject({
      type: 'urn:rd-v2:problem:module-disabled',
      title: 'Module not enabled for this Organization',
      status: 403,
    });
  });
});

describe('framework errors', () => {
  let stack: Awaited<ReturnType<typeof startStack>>;
  beforeAll(async () => {
    stack = await startStack('bi');
    stack.app.post('/v1/test-echo', { config: { access: 'public' } }, async () => ({}));
  });
  afterAll(() => stack.stop());

  it('titles a framework 4xx error with the HTTP status text, not an internal code', async () => {
    const res = await stack.app.inject({
      method: 'POST',
      url: '/v1/test-echo',
      headers: { 'content-type': 'text/xml' },
      payload: '<x/>',
    });

    expect(res.statusCode).toBe(415);
    expect(res.json()).toMatchObject({ type: 'about:blank', title: 'Unsupported Media Type', status: 415 });
  });
});
