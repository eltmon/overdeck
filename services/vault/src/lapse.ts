/**
 * What a vault above the free cap does when its plan ended (PAN-4297 D-10; the lapse dates are PAN-4294 D-7).
 * It cannot wait for a machine to call, so it asks the account service itself, once a week and again at the
 * moment of the deletion.
 */
import { FREE_STORAGE_CAP_BYTES, type VaultEntitlementResult } from '../../account/src/contract.ts';

export const LAPSE_CHECK_MS = 7 * 24 * 60 * 60 * 1000;
/** After the account service did not answer. */
export const LAPSE_RETRY_MS = 60 * 60 * 1000;

/** `delete` the vault, or look again at `checkAt` (null = no more). */
export type LapseDecision = 'delete' | { checkAt: number | null };

export function decideLapse(answer: VaultEntitlementResult, usedBytes: number, now: number): LapseDecision {
  if (usedBytes <= FREE_STORAGE_CAP_BYTES) return { checkAt: null };
  // A deleted account or one without access: the account's own deletion job takes care of the vault.
  if (!answer.ok || answer.entitlement.lapse === null) return { checkAt: now + LAPSE_CHECK_MS };
  const { deletesAt } = answer.entitlement.lapse;
  if (deletesAt > now) return { checkAt: deletesAt };
  return usedBytes > answer.entitlement.storageBytesCap ? 'delete' : { checkAt: now + LAPSE_CHECK_MS };
}
