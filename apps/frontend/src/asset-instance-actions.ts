/** What a User may do with an RD Asset Instance, as BI's backend enforces it (spec §5.1, maker-checker). */
export type InstanceAction = 'submit' | 'approve' | 'reject' | 'resume' | 'abandon';

/**
 * The actions to offer: the maker submits a draft; a BI Approver who is not the maker approves or rejects it; a BI
 * Operator resumes a stopped deployment, or abandons it while it is not yet registered. The backend still decides.
 */
export function instanceActions(
  instance: { status: string; makerId: string; failure: string | null },
  user: { id: string; roles: string[] },
): InstanceAction[] {
  const operator = user.roles.includes('bi.operator');
  const isMaker = instance.makerId === user.id;
  switch (instance.status) {
    case 'DRAFT':
      return operator && isMaker ? ['submit'] : [];
    case 'PENDING_APPROVAL':
      return user.roles.includes('bi.approver') && !isMaker ? ['approve', 'reject'] : [];
    case 'APPROVED':
    case 'DEPLOYING':
      return operator && instance.failure ? ['resume', 'abandon'] : [];
    case 'DEPLOYED':
      return operator && instance.failure ? ['resume'] : [];
    default:
      return [];
  }
}
