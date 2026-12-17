import type { Role } from './config.ts';

/**
 * Business Roles per Organization role (spec §6.5). `bi.user-admin` is a sandbox addition: §6.5 names no BI role
 * that manages BI Users (#73). BI Supervisor reads BI's audit log, as Bank Viewer/Auditor does for a bank.
 */
export const businessRoles = {
  bi: ['bi.operator', 'bi.approver', 'bi.supervisor', 'bi.policy-admin', 'bi.infra-admin', 'bi.issuer-rep', 'bi.user-admin'],
  bank: ['bank.operator', 'bank.approver', 'bank.viewer', 'bank.user-admin'],
} as const satisfies Record<Role, readonly string[]>;

export type BusinessRole = (typeof businessRoles)[Role][number];

/** Roles that read the audit log and every instruction, and nothing more. */
export const auditors = ['bank.viewer', 'bi.supervisor'] as const satisfies readonly BusinessRole[];

/** User administration roles. */
export const userAdmins = ['bi.user-admin', 'bank.user-admin'] as const satisfies readonly BusinessRole[];

export const roleNames: Record<BusinessRole, string> = {
  'bi.operator': 'BI Operator',
  'bi.approver': 'BI Approver',
  'bi.supervisor': 'BI Supervisor',
  'bi.policy-admin': 'BI Policy Administrator',
  'bi.infra-admin': 'BI Infrastructure Administrator',
  'bi.issuer-rep': 'Issuer Representative',
  'bi.user-admin': 'BI User Administrator',
  'bank.operator': 'Bank Operator',
  'bank.approver': 'Bank Approver',
  'bank.viewer': 'Bank Viewer/Auditor',
  'bank.user-admin': 'Bank User Administrator',
};

/**
 * Segregation of duties (#73): a User holds at most one of the duties maker, checker, user administration and audit,
 * and BI's policy, infrastructure and issuer functions never combine with a maker or checker duty.
 */
const dutyOf: Record<BusinessRole, 'maker' | 'checker' | 'admin' | 'audit' | 'function'> = {
  'bi.operator': 'maker',
  'bank.operator': 'maker',
  'bi.approver': 'checker',
  'bank.approver': 'checker',
  'bi.user-admin': 'admin',
  'bank.user-admin': 'admin',
  'bi.supervisor': 'audit',
  'bank.viewer': 'audit',
  'bi.policy-admin': 'function',
  'bi.infra-admin': 'function',
  'bi.issuer-rep': 'function',
};

export function breaksSegregation(roles: readonly BusinessRole[]): boolean {
  const duties = new Set(roles.map((r) => dutyOf[r]));
  const exclusive = ['maker', 'checker', 'admin', 'audit'].filter((d) => duties.has(d as never));
  return exclusive.length > 1 || (duties.has('function') && (duties.has('maker') || duties.has('checker')));
}
