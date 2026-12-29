/**
 * PAN-7978: why Start does not apply to an issue, from the facts that its labels do not carry: a veto in the sequence and
 * the issues that block it. Null while it loads or when it fails; then the labels decide.
 */
import { usePickupState } from '../../components/backlog/usePickupState';
import type { StartHold } from './userFacingState';

export function useStartHold(issueId: string, enabled: boolean): StartHold | null {
  const { facts, constraint } = usePickupState(issueId, enabled);
  if (!enabled) return null;
  if (facts.vetoed) return 'vetoed';
  return constraint?.kind === 'blocked-by' && constraint.blockers.length > 0 ? { blockers: constraint.blockers } : null;
}
