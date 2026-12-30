/** The words for where a conversation runs, and with what. */
import { compactModelName } from '../../lib/model-names';
import type { Conversation } from '../CommandDeck/conversation-types';
import { chipMachineLabel } from '../CommandDeck/LinkedConversationRow';
import { HARNESS_BRANDS } from '../shared/branding';

export function machineOf(row: Pick<Conversation, 'machineLabel'>): string {
  return chipMachineLabel(row.machineLabel ?? 'a linked machine');
}

/** A harness that has no brand here, for example one of a newer server, is left out. */
export function metaLine(row: { harness?: string | null | undefined; model?: string | null | undefined }): string {
  const brand = row.harness && Object.hasOwn(HARNESS_BRANDS, row.harness) ? HARNESS_BRANDS[row.harness as keyof typeof HARNESS_BRANDS] : null;
  return [brand?.label, row.model ? compactModelName(row.model) : null].filter(Boolean).join(' · ');
}
