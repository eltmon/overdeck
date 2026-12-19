/**
 * PAN-6825: the Mine / Agents / All filter over the conversation tree. It runs
 * after buildConversationTree, so a nested conversation never becomes a
 * top-level row. The matching rule is the palette's.
 */
import { matchesConversationOriginFilter, type ConversationOriginFilter, type PaletteConversationHit } from '../palette-conversation-hits';
import type { ConversationTreeNode } from './conversation-tree';
import { groupNeedsYou, type TriageConversation } from './conversation-triage';

/** A local type, like TriageConversation, so this module never imports the list. */
export interface OriginConversation extends TriageConversation {
  name: string;
  startedBy?: PaletteConversationHit['startedBy'];
}

/** Keeps a group when any conversation in it matches, needs you, or is selected. Order is preserved. */
export function splitTreeByOrigin<C extends OriginConversation>(
  nodes: readonly ConversationTreeNode<C>[],
  filter: ConversationOriginFilter,
  selectedName: string | null,
): { shown: ConversationTreeNode<C>[]; hidden: ConversationTreeNode<C>[] } {
  const shown: ConversationTreeNode<C>[] = [];
  const hidden: ConversationTreeNode<C>[] = [];
  for (const node of nodes) {
    const keep = groupNeedsYou(node) || [node, ...node.descendants].some(({ conv }) =>
      conv.name === selectedName || matchesConversationOriginFilter(conv.startedBy, filter));
    (keep ? shown : hidden).push(node);
  }
  return { shown, hidden };
}

/** Conversations in these groups, nested ones included. */
export function countConversations(nodes: readonly ConversationTreeNode[]): number {
  return nodes.reduce((total, node) => total + 1 + node.descendants.length, 0);
}

/** What a list the filter emptied says. Never used for `all`, which hides nothing. */
export function originEmptyText(filter: ConversationOriginFilter, favorites: boolean): string {
  return `No ${favorites ? 'favorites' : 'conversations'} started by ${filter === 'agents' ? 'agents' : 'you'}`;
}
