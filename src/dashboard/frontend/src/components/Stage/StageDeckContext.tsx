import type { BrowserTabOwner } from '@overdeck/contracts'
import { createContext, useContext } from 'react'
import type { OpenDockInput } from '../dock/workDockStore'
import type { Conversation } from '../CommandDeck/ConversationList'

export type { OpenDockInput } from '../dock/workDockStore'

/** Input for `openBeside` (PAN-5287 §6.2). */
export interface OpenBesideInput {
  rootId: string
  path: string
  line?: number
  preview?: boolean
  view?: 'edit' | 'preview'
  fragment?: string
  besidePaneId?: string
}

/** Input for `openBrowserBeside` (PAN-6038 D-11, D-13). */
export interface OpenBrowserBesideInput {
  owner: BrowserTabOwner
  url?: string
  /** PAN-6047: show this tab of the owner (a dev server opened on its machine). */
  tabId?: string
  besidePaneId?: string
}

/**
 * StageDeckContext — lets components nested arbitrarily deep inside a Stage
 * pane (AgentPane → ConversationPanel → ChatMarkdown → MarkdownFileLink, PAN-3260)
 * open or focus an editor tab in their deck, without prop-threading `StageApi`/
 * `StageContext` (which are only handed to pane wrappers, not their descendants).
 *
 * `null` outside a Stage (e.g. popout conversation windows, ConversationDock,
 * issue-drawer transcripts) — consumers must treat that as "no deck available"
 * and fall back to their existing non-deck behavior.
 */
export interface StageDeckContextValue {
  /** The deck's pane-store key (the project key). */
  deckKey: string
  /** Open (or focus) an internal markdown editor tab for `filePath`. A non-null
   *  `citeConversationName` becomes (or replaces) the tab's cite target (PAN-4658 D4). */
  openOrFocusEditorPane: (filePath: string, label: string, citeConversationName?: string | null) => void
  /** Open (or focus) the agent tab for a conversation (PAN-4658 D10). */
  openOrFocusAgentPane: (conversationId: string, label: string) => void
  /**
   * Focus a pane that is already in the deck and, while the deck is split, put
   * it on screen: a pane outside the grid replaces a region other than
   * `besidePaneId`'s, so the caller (e.g. the explorer, PAN-5186) stays visible.
   */
  revealPane?: (paneId: string, besidePaneId?: string) => void
  /** Open a code pane for rootId/path beside `besidePaneId` (default: the active pane). Splits the deck ('row') when it is not split. Returns the code pane id. */
  openBeside?: (input: OpenBesideInput) => string
  /** Open (or focus) the owner's browser pane beside `besidePaneId` (default: the active pane), splitting the deck like `openBeside`. Returns the pane id. */
  openBrowserBeside?: (input: OpenBrowserBesideInput) => string
  /** Open the dock on a tab, optionally revealing a path or a diff (PAN-5284 §6.2). Writes workDockStore only. */
  openDock?: (input: OpenDockInput) => void
  /** The conversation in the first other layout leaf (PAN-5290 C-D3); null when not split or none is a conversation. */
  conversationBeside?: (paneId: string) => Conversation | null
}

const StageDeckContext = createContext<StageDeckContextValue | null>(null)

export const StageDeckProvider = StageDeckContext.Provider

/** Returns the enclosing Stage deck's context, or null when rendered outside a Stage. */
export function useStageDeck(): StageDeckContextValue | null {
  return useContext(StageDeckContext)
}
