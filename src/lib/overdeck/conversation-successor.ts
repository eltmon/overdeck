/**
 * Which conversation a chat tie means now (PAN-7880 D-7). A tie keeps the name it was made with; every
 * use follows the row's successors from there: `/clear` first, then a finished handoff.
 *
 * A handoff counts only when its row exists, has no `forkStatus` and does not end at an archived row, so
 * a discarded handoff falls back to its source by itself. An archived row in the middle of a chain is
 * passed: A, handed to B, handed to C, means C also after B was archived. Forks and lanes are never
 * followed, because no successor link points to them.
 *
 * Not `resolveClearChainHead`: that one answers who owns a terminal session and stops at a handoff.
 */
import { getConversationById, getConversationByName, type LegacyConversation } from './conversations.js';

export type SuccessorRow = Pick<LegacyConversation, 'id' | 'clearedToConvId' | 'handoffTargetConvId' | 'archivedAt' | 'forkStatus' | 'releasedTo'>;

export interface SuccessorLookup<T extends SuccessorRow> {
  byName(name: string): T | null;
  byId(id: number): T | null;
}

export type TiedConversation<T extends SuccessorRow = LegacyConversation> =
  | { readonly kind: 'ok'; readonly conversation: T }
  | { readonly kind: 'gone' | 'archived' | 'released' };

const MAX_STEPS = 64;

/** The newest successor of `row`; null for a cycle, a missing `/clear` row or a chain that is too long. */
function newestOf<T extends SuccessorRow>(row: T, byId: (id: number) => T | null, seen: Set<number>): T | null {
  if (seen.has(row.id) || seen.size >= MAX_STEPS) return null;
  seen.add(row.id);
  if (row.clearedToConvId !== null) {
    const next = byId(row.clearedToConvId);
    return next === null ? null : newestOf(next, byId, seen);
  }
  const target = row.handoffTargetConvId === null ? null : byId(row.handoffTargetConvId);
  if (target === null || target.forkStatus !== null) return row;
  const newest = newestOf(target, byId, seen);
  return newest !== null && newest.archivedAt !== null ? row : newest;
}

const DATABASE: SuccessorLookup<LegacyConversation> = { byName: (name) => getConversationByName(name), byId: (id) => getConversationById(id) };

export function resolveTiedConversation(name: string): TiedConversation;
export function resolveTiedConversation<T extends SuccessorRow>(name: string, lookup: SuccessorLookup<T>): TiedConversation<T>;
export function resolveTiedConversation(name: string, lookup: SuccessorLookup<SuccessorRow> = DATABASE): TiedConversation<SuccessorRow> {
  const start = lookup.byName(name);
  const conversation = start === null ? null : newestOf(start, (id) => lookup.byId(id), new Set());
  if (conversation === null) return { kind: 'gone' };
  if (conversation.archivedAt !== null) return { kind: 'archived' };
  if (conversation.releasedTo !== null) return { kind: 'released' };
  return { kind: 'ok', conversation };
}
