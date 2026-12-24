/** PAN-7128 WI-21: the operator-push wait. Its decision is made in `packages/contracts/src/needs-you-decisions.ts`. */
import type { DerivedOperatorPush } from '@overdeck/contracts';

export { OPERATOR_PUSH_KIND, operatorPushDecisions } from '@overdeck/contracts';

/** The command that pushes one repository's issue branch, as `pan done` printed it (the server builds it). */
export function operatorPushCommand(repo: DerivedOperatorPush['repos'][number]): string {
  return repo.pushCommand;
}
