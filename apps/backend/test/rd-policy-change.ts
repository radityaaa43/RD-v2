// An RD policy change as a BI Policy Administrator makes it and a BI Approver checks it (rd.policy.change, FR-13).
import type { FastifyInstance } from 'fastify';
import type { Session } from './stack.ts';

/**
 * Makes `change` as an rd.policy.change Instruction, approves it, and resolves once the hook has it: with the version it
 * became, or null when the hook refused it and it was dropped.
 */
/** Sets the limit on RD in circulation, raw units, and no other; the default is BI's at deployment. */
export const setCirculationLimit = async (app: FastifyInstance, admin: Session, approver: Session, totalCirculation = '100000000000000000') => {
  const limits = { totalCirculation, perIssuance: '0', perRedemption: '0', perTransfer: '0', maximumBalance: '0', minimumBalance: '0' };
  if (!(await approvedRdPolicyChange(app, admin, approver, { change: 'limits', limits }))) throw new Error('the RD hook refused the limits');
};

export async function approvedRdPolicyChange(app: FastifyInstance, admin: Session, approver: Session, change: object, timeoutMs = 30_000) {
  const before = await versions(app, admin);
  const made = await app.inject({ method: 'POST', url: '/v1/instructions', ...admin, payload: { operation: 'rd.policy.change', payload: change } });
  if (made.statusCode !== 201) throw new Error(`rd.policy.change refused: ${made.body}`);
  const approved = await app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...approver });
  if (approved.statusCode !== 200) throw new Error(`rd.policy.change approval refused: ${approved.body}`);
  for (const end = Date.now() + timeoutMs; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) {
    const policy = (await app.inject({ method: 'GET', url: '/v1/rd/policy', cookies: admin.cookies })).json() as { pending: boolean; policyVersion: number };
    if (policy.pending) continue;
    const [latest] = await versions(app, admin);
    return latest!.version > before[0]!.version ? latest! : null;
  }
  throw new Error('the RD policy change never reached the hook');
}

async function versions(app: FastifyInstance, session: Session) {
  return (await app.inject({ method: 'GET', url: '/v1/rd/policy/versions?limit=1', cookies: session.cookies })).json().items as {
    version: number;
    policy: object;
    changedBy: string | null;
    checkerId: string | null;
    transactionHash: string | null;
  }[];
}
