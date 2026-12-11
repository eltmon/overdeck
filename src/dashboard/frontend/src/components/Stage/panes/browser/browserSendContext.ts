/**
 * Where a browser pane's notes can go (PAN-6041, PRD §5.9, D-10). `BrowserPane` provides it
 * around Design Mode; the notes tray reads it to open the Send-to popover with the tab's owner,
 * the pane's deck and the conversation "Attach to the composer instead" targets.
 */
import type { BrowserTabOwner } from '@overdeck/contracts'
import { useQuery } from '@tanstack/react-query'
import { createContext, useContext } from 'react'

import type { Conversation } from '../../../CommandDeck/ConversationList'
import { fetchConversations } from '../../../CommandDeck/ConversationList'
import { selectPanesForWorkspace, usePanesStore, type WorkspacePane } from '../../../../lib/panesStore'

export interface AttachTarget {
  readonly name: string
  readonly title: string
}

export interface BrowserSendContextValue {
  readonly owner: BrowserTabOwner
  readonly deckKey: string | null
  readonly attachTarget: AttachTarget | null
}

export const BrowserSendContext = createContext<BrowserSendContextValue | null>(null)

export function useBrowserSendContext(): BrowserSendContextValue | null {
  return useContext(BrowserSendContext)
}

/**
 * D-10: the owner conversation for a conversation-owned tab; otherwise the first agent pane of
 * the deck whose conversation is in the conversations list; otherwise null.
 */
export function resolveAttachTarget(
  owner: BrowserTabOwner,
  panes: readonly WorkspacePane[],
  conversations: readonly Conversation[],
): AttachTarget | null {
  const titleOf = (name: string) => {
    const conversation = conversations.find((entry) => entry.name === name)
    return conversation?.title ?? conversation?.name ?? name
  }
  if (owner.kind === 'conversation') return { name: owner.name, title: titleOf(owner.name) }
  for (const pane of panes) {
    if (pane.paneType !== 'agent' || !pane.conversationId) continue
    if (conversations.some((entry) => entry.name === pane.conversationId)) return { name: pane.conversationId, title: titleOf(pane.conversationId) }
  }
  return null
}

/**
 * The context value for a browser pane in `deckKey`. The conversations query runs only while
 * `enabled` (Design Mode on); otherwise it reads whatever the shared cache holds.
 */
export function useBrowserSendContextValue(owner: BrowserTabOwner, deckKey: string, enabled: boolean): BrowserSendContextValue {
  const panes = usePanesStore(selectPanesForWorkspace(deckKey))
  const { data: conversations = [] } = useQuery({ queryKey: ['conversations'], queryFn: fetchConversations, enabled })
  return { owner, deckKey, attachTarget: resolveAttachTarget(owner, panes, conversations) }
}
