import { useId, useRef, useState } from 'react'
import type { NewsPull, ProjectNews } from '@overdeck/contracts'
import { newsParts, useFailingMains, useOneProjectNews, useQuietNews, useReportLook, type NewsPart } from '../../../lib/projectNews'
import { cn } from '../../../lib/utils'

const LINK = 'hover:underline focus-visible:underline underline-offset-2'

/** One part of the news: a link when it leads somewhere. Only a failing default branch has a colour. */
export function NewsPartView({ part }: { part: NewsPart }) {
  const tone = part.kind === 'main' && !part.isNeutral ? 'text-state-stuck' : 'text-muted-foreground'
  if (!part.href) return <span className={tone} title={part.title}>{part.text}</span>
  return (
    <a className={cn(tone, LINK)} href={part.href} target="_blank" rel="noopener noreferrer" title={part.title}>
      {part.text}
    </a>
  )
}

/** The pull requests behind a part that stands for more than one. */
function pullsOf(news: ProjectNews, part: NewsPart): { pulls: NewsPull[]; count: number } | null {
  const [pulls, count] = part.kind === 'merges' ? [news.pulls?.merges, news.merges?.count ?? 0]
    : part.kind === 'reviews' ? [news.pulls?.reviews, news.reviews.count]
    : [undefined, 0]
  return pulls && count > 1 ? { pulls, count } : null
}

/**
 * PAN-7685: what changed in the project since the person was last there. Renders nothing before the first answer. With
 * an answer on the screen it reports the person's look (`useReportLook`).
 */
export function ProjectNewsLine({ projectKey }: { projectKey: string }) {
  const root = useRef<HTMLDivElement>(null)
  const listId = useId()
  const [open, setOpen] = useState<NewsPart['kind'] | null>(null)
  const { news, nowMs } = useOneProjectNews(projectKey)
  const failingMain = useFailingMains()
  const isQuiet = useQuietNews(news?.ofOthers === true)
  useReportLook(root, news)
  if (!news) return null

  const parts = newsParts(news, failingMain(news), nowMs, 'page', isQuiet(news))
  const openPart = parts.find((part) => part.kind === open)
  const list = openPart ? pullsOf(news, openPart) : null
  return (
    <div ref={root} role="group" aria-label="What changed" data-testid="project-news" className="min-w-0 text-[13px]">
      <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-1">
        {parts.map((part, index) => (
          <span key={part.text} className="inline-flex min-w-0 items-baseline gap-x-1.5">
            {index > 0 && <span aria-hidden className="text-muted-foreground">·</span>}
            {pullsOf(news, part) ? (
              <button
                type="button"
                className={cn('text-left text-muted-foreground', LINK)}
                title={part.title}
                aria-expanded={open === part.kind}
                aria-controls={open === part.kind ? listId : undefined}
                onClick={() => setOpen(open === part.kind ? null : part.kind)}
              >
                {part.text}
              </button>
            ) : <NewsPartView part={part} />}
          </span>
        ))}
      </div>
      {openPart && list && (
        <ul id={listId} aria-label={openPart.text} className="mt-2 flex flex-col gap-1">
          {list.pulls.map((pull) => (
            <li key={pull.url} className="min-w-0 truncate">
              <a className={cn('text-foreground', LINK)} href={pull.url} target="_blank" rel="noopener noreferrer">
                {news.repositories.length > 1 ? `${pull.repository}#${pull.number}` : `#${pull.number}`}
                {pull.title && ` ${pull.title}`}
              </a>
            </li>
          ))}
          {list.count > list.pulls.length && openPart.href && (
            <li>
              <a className={cn('text-muted-foreground', LINK)} href={openPart.href} target="_blank" rel="noopener noreferrer">All on GitHub</a>
            </li>
          )}
        </ul>
      )}
    </div>
  )
}
