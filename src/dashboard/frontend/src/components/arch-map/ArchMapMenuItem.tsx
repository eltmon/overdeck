/**
 * "Show on architecture map" in the conversation header menu (PAN-6725 FR-10).
 * Opens the project's default architecture map with the conversation's issue
 * as the input; a conversation without an issue opens the map without
 * changing its inputs (D-10). Rendered only inside a Stage deck.
 */
import { useQuery } from '@tanstack/react-query'
import { Network } from 'lucide-react'
import { EMPTY_IMPACT_INPUTS } from '@overdeck/contracts'
import type { Conversation } from '../CommandDeck/ConversationList'
import { fetchRegisteredProjects } from '../CommandDeck/UnknownProjectState'
import { resolveEffectiveProjectKey } from '../CommandDeck/projectsData'
import { MenuItemButton } from '../shared/ContextMenu'
import { useStageDeckActions } from '../Stage/StageDeckContext'
import { usePanesStore } from '../../lib/panesStore'
import { archMapPaneSpec } from './archMapPaneSpec'

/** PAN-6725: opens the project's default architecture map with the conversation's issue as input. */
export function ArchMapMenuItem({ conversation, onDone }: { conversation: Conversation; onDone: () => void }) {
  const deck = useStageDeckActions()
  const { data: registeredProjects } = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects, staleTime: 60000 })
  const project = conversation.projectKey ?? resolveEffectiveProjectKey(conversation, registeredProjects ?? []) ?? null
  if (!deck || !project) return null
  const issueId = conversation.issueId
  return (
    <MenuItemButton
      data-testid="conversation-menu-arch-map"
      onClick={() => {
        onDone()
        usePanesStore.getState().addPane(
          deck.deckKey,
          archMapPaneSpec({
            projectKey: project,
            mapName: null,
            ...(issueId ? { inputs: { ...EMPTY_IMPACT_INPUTS, issues: [issueId.toUpperCase()] } } : {}),
          }),
        )
      }}
    >
      <Network size={14} />
      Show on architecture map
    </MenuItemButton>
  )
}
