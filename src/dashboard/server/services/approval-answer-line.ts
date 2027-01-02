/**
 * The one line that an answer leaves in the chat while it waits for the owner (PAN-8484). It is removed when the answer
 * went out, or when the owner discarded it or let it lie for 7 days, and then nothing is posted in its place. A door
 * without `status` posts the line and keeps it.
 *
 * A message that a conversation prepared has no line, because its place hears nothing before it is sent.
 */
import type { ForeignMessageRecord } from '../../../lib/overdeck/foreign-message-records.js';
import type { GateStatus } from './approval-gate.js';

export const answerWaitsText = (owner: string | null): string => `The answer waits for ${owner ?? 'the owner'}'s approval.`;

type Entry = Pick<ForeignMessageRecord, 'id' | 'door' | 'payload'>;

export function makeAnswerLine(tell: (id: string, door: string, payload: unknown, text: string, status: GateStatus) => void) {
  return {
    waits({ id, door, payload }: Entry, ownerName: string | null): void {
      tell(id, door, payload, answerWaitsText(ownerName), 'answerWaits');
    },
    /** False for a message of a person, whose writer has to hear how it ended. */
    over({ id, door, payload, kind, context }: Entry & Pick<ForeignMessageRecord, 'kind' | 'context'>): boolean {
      // The prepared one may answer a question whose own answer still waits.
      if (kind === 'answer' && context.prepared === undefined) tell(id, door, payload, '', 'answerOver');
      return kind === 'answer';
    },
  };
}
