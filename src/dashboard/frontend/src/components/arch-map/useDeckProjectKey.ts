/**
 * The registered project key of a deck (PAN-6725 D-4). A deck is keyed by the
 * project's name or key; the architecture map routes take the key.
 */
import { useQuery } from '@tanstack/react-query'
import { fetchRegisteredProjects, findRegisteredProject } from '../CommandDeck/UnknownProjectState'

export function useDeckProjectKey(deckKey: string): string | null {
  const { data } = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects, staleTime: 60_000 })
  return findRegisteredProject(data ?? [], deckKey)?.key ?? null
}
