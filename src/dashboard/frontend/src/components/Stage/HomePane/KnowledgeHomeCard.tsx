// The Knowledge card on Project home (PAN-6388, FR-15): the project's wikis
// and its OKF bundle, each with Browse (opens the wiki tab) and, for an OKF
// bundle, a link to the full viewer. Renders nothing while loading, on an
// error, or when the project has no wiki.

import { useQuery } from '@tanstack/react-query'
import { BookOpen, ExternalLink } from 'lucide-react'
import type { WikiRef } from '@overdeck/contracts'

import { openPath } from '../../home/advanced/homeLinks'
import { wikiRoots } from '../../wiki/wiki-rpc'

export interface KnowledgeHomeCardProps {
  projectKey: string
  onBrowse(wiki: WikiRef): void
}

const BADGE = 'badge-bg-muted shrink-0 border border-border px-1.5 py-0.5 text-[11px] leading-none text-muted-foreground'
const ACTION =
  'inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground'

export function KnowledgeHomeCard({ projectKey, onBrowse }: KnowledgeHomeCardProps) {
  const rootId = `project:${projectKey}`
  const wikis = useQuery({ queryKey: ['wiki-roots', rootId], queryFn: () => wikiRoots(rootId), staleTime: 60_000 }).data
    ?.wikis
  if (!wikis || wikis.length === 0) return null

  return (
    <section aria-label="Knowledge" className="flex flex-col gap-2.5">
      <div className="flex items-center gap-2">
        <h3 className="text-[14px] font-semibold text-foreground">Knowledge</h3>
      </div>
      <ul className="m-0 flex list-none flex-col gap-1 overflow-hidden rounded-[10px] border border-border bg-card p-2.5">
        {wikis.map((wiki) => (
          <li
            key={`${wiki.rootId}\u0000${wiki.basePath}`}
            data-testid="knowledge-wiki"
            className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5"
          >
            <BookOpen size={14} aria-hidden className="shrink-0 text-muted-foreground" />
            <span className="min-w-0 truncate text-[13px] text-foreground" title={wiki.basePath || wiki.label}>
              {wiki.label}
            </span>
            <span className={BADGE}>{wiki.kind === 'okf' ? 'OKF bundle' : 'Wiki'}</span>
            <span className="flex-1" />
            {wiki.kind === 'okf' ? (
              <button type="button" className={ACTION} onClick={() => openPath('/knowledge')}>
                <ExternalLink size={13} aria-hidden />
                Full viewer
              </button>
            ) : null}
            <button type="button" className={ACTION} onClick={() => onBrowse(wiki)}>
              Browse
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}
