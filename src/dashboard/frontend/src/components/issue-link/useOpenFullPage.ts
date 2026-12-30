import { useContext } from 'react';
import { useQuery } from '@tanstack/react-query';

import { fetchRegisteredProjects } from '../../lib/registeredProjects';
import { useProjectResolver } from '../../lib/selectors/projectOf';
import { DeckNavigationContext } from '../frame/deck/deckNavigation';

/** Opens an issue as the full page, its tab in its project's deck (PAN-8027). Null for an issue without a project. */
export function useOpenFullPage(issueId: string | null): ((view?: { tab?: string; agentId?: string }) => void) | null {
  const navigation = useContext(DeckNavigationContext);
  const resolver = useProjectResolver();
  const { data: projects } = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects });
  const key = issueId ? resolver.issue(issueId) : undefined;
  const project = key && Array.isArray(projects) ? projects.find((candidate) => candidate.key === key) : undefined;
  if (!navigation || !issueId || !project) return null;
  // A deck is named after the project, not after its key: the bare key would open an empty deck.
  const projectKey = project.name ?? project.key;
  return (view) => navigation.openInDeck({ projectKey, issueId, ...view });
}
