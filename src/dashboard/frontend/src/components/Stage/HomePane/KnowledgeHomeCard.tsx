// Explore's knowledge rows on Project home (PAN-6388 FR-15, PAN-6898): the
// project's wikis and its OKF bundle, each with Browse (opens the wiki tab) and, for an OKF
// bundle, a link to the full viewer. Renders nothing while loading, on an
// error, or when the project has no wiki.

import { useQuery } from '@tanstack/react-query'
import { BookOpen } from 'lucide-react'
import type { WikiRef } from '@overdeck/contracts'

import { openPath } from '../../home/advanced/homeLinks'
import { wikiRoots } from '../../wiki/wiki-rpc'
import { EXPLORE_ACTION, ExploreRow } from './ExploreSection'

export interface KnowledgeHomeCardProps {
  projectKey: string
  onBrowse(wiki: WikiRef): void
}

export function KnowledgeHomeCard({ projectKey, onBrowse }: KnowledgeHomeCardProps) {
  const rootId = `project:${projectKey}`
  const wikis = useQuery({ queryKey: ['wiki-roots', rootId], queryFn: () => wikiRoots(rootId), staleTime: 60_000 }).data
    ?.wikis
  if (!wikis || wikis.length === 0) return null

  return (
    <>
      {wikis.map((wiki) => (
        <ExploreRow
          key={`${wiki.rootId}\u0000${wiki.basePath}`}
          data-testid="knowledge-wiki"
          icon={BookOpen}
          name={wiki.label}
          caption={wiki.kind === 'okf' ? 'OKF bundle' : 'Wiki'}
          title={wiki.basePath || wiki.label}
        >
          {wiki.kind === 'okf' && (
            <button type="button" className={EXPLORE_ACTION} onClick={() => openPath('/knowledge')}>
              Full viewer
            </button>
          )}
          <button type="button" className={EXPLORE_ACTION} onClick={() => onBrowse(wiki)}>
            Browse
          </button>
        </ExploreRow>
      ))}
    </>
  )
}
