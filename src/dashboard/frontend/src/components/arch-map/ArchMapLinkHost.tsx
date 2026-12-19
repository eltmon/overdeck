/**
 * The `/architecture-map?project=…` view link (PAN-6725 D-2, FR-12) that
 * `pan map impact` prints as `viewUrl`. On mount at that path, the host opens
 * (or focuses) the project's architecture map tab with exactly the link's map
 * and inputs, then moves the URL to the project's deck, as OpenPathHost does
 * for `/open`.
 */
import { useEffect, useRef } from 'react'
import { toast } from 'sonner'
import { ARCH_MAP_VIEW_PATHNAME, parseArchMapViewSearch, projectDeckKey } from '@overdeck/contracts'
import { usePanesStore } from '../../lib/panesStore'
import { fetchRegisteredProjects, type RegisteredProject } from '../CommandDeck/UnknownProjectState'
import { useDeckNavigation, type DeckNavigation } from '../frame/deck/deckNavigation'
import { archMapPaneSpec } from './archMapPaneSpec'

async function openViewLink(navigation: () => DeckNavigation): Promise<void> {
  const target = parseArchMapViewSearch(new URLSearchParams(window.location.search))
  if (!target) {
    toast.error('Nothing to open: the link names no project')
    window.history.replaceState(null, '', '/')
    return
  }
  let project: RegisteredProject | undefined
  try {
    project = (await fetchRegisteredProjects()).find((p) => p.key === target.projectKey)
  } catch {
    project = undefined
  }
  if (!project) {
    toast.error(`${target.projectKey} isn't a project on this dashboard`)
    window.history.replaceState(null, '', '/')
    return
  }
  const deckKey = projectDeckKey({ key: project.key, name: project.name })
  const panes = usePanesStore.getState()
  panes.ensureHome(deckKey)
  navigation().openInDeck({ projectKey: deckKey })
  usePanesStore.getState().addPane(deckKey, archMapPaneSpec({ projectKey: project.key, mapName: target.map, inputs: target.inputs }))
  if (window.location.pathname === ARCH_MAP_VIEW_PATHNAME) {
    window.history.replaceState(null, '', `/command-deck/${encodeURIComponent(deckKey)}`)
  }
}

export function ArchMapLinkHost() {
  const navigation = useDeckNavigation()
  const navigationRef = useRef(navigation)
  const started = useRef(false)

  useEffect(() => {
    navigationRef.current = navigation
  }, [navigation])

  useEffect(() => {
    if (started.current || window.location.pathname !== ARCH_MAP_VIEW_PATHNAME) return
    started.current = true
    void openViewLink(() => navigationRef.current)
  }, [])

  return null
}
