// S4: one Organization's stack keeps running with another's stopped, within the limits of spec §1.3 (AC-N03.1). Bank BCA's
// frontend, backend and application PostgreSQL are stopped; BI's stays up, since nothing new settles without BI (R2 is not met).
// The devnet nodes keep running: other S3 runs share them.
import { afterAll, describe, expect, test } from 'vitest';
import { frontendUrl, fromBackend, kubectl, namespaceOf, nodeUrls, resultOf, rpc, type Org } from './orgs.ts';

const stopped: Org = 'bca';
const running: Org[] = ['bi', 'bri', 'mandiri'];

const scale = (replicas: number) =>
  kubectl(namespaceOf(stopped), 'scale', 'deployment/frontend', 'deployment/backend', 'statefulset/postgres', `--replicas=${replicas}`);

afterAll(async () => {
  await scale(1);
  await kubectl(namespaceOf(stopped), 'rollout', 'status', 'deployment/backend', 'deployment/frontend', '--timeout=180s');
}, 200_000);

describe('one Organization\'s stack stopped (AC-N03.1)', () => {
  test('with Bank BCA\'s stack stopped, BI, Bank BRI and Bank Mandiri serve their users and reach their own Paladin node', async () => {
    await scale(0);
    await kubectl(namespaceOf(stopped), 'wait', '--for=delete', 'pod', '-l', 'app.kubernetes.io/name in (backend,frontend,postgres)', '--timeout=120s');

    await expect(fetch(`${frontendUrl(stopped)}/v1/organization`, { signal: AbortSignal.timeout(3000) })).rejects.toThrow();
    for (const org of running) {
      const organization = (await (await fetch(`${frontendUrl(org)}/v1/organization`)).json()) as { id: string };
      expect(organization.id).toBe(org);
      expect(resultOf(await fromBackend(namespaceOf(org), nodeUrls(org).paladin, rpc('transport_nodeName')))).toBe(org);
    }
  }, 180_000);
});
