// A wiki page's front matter as a header (PAN-6388, D7): the title, neutral
// badges for type, area and each tag (taxonomy, so never coloured), the
// updated date and a collapsed Sources list. Replaces the key/value list the
// plain Markdown preview shows.

import type { WikiPage } from '@overdeck/contracts'

export interface WikiPageHeaderProps {
  title: string
  frontMatter: WikiPage['frontMatter']
}

const BADGE = 'badge-bg-muted border border-border px-1.5 py-0.5 text-[11px] leading-none text-muted-foreground'

function isWebLink(source: string): boolean {
  return source.startsWith('http://') || source.startsWith('https://')
}

export function WikiPageHeader({ title, frontMatter }: WikiPageHeaderProps) {
  const badges = [
    ...(frontMatter.type ? [frontMatter.type] : []),
    ...(frontMatter.area ? [frontMatter.area] : []),
    ...frontMatter.tags,
  ]
  const { sources } = frontMatter
  return (
    <header data-testid="wiki-page-header" className="mb-4 border-b border-border px-4 pb-3 pt-4">
      <h1 className="m-0 text-xl font-medium text-foreground">{title}</h1>
      {badges.length > 0 || frontMatter.updated ? (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {badges.map((badge, i) => (
            <span key={`${badge}-${i}`} data-testid="wiki-badge" className={BADGE}>
              {badge}
            </span>
          ))}
          {frontMatter.updated ? (
            <span className="text-[12px] text-muted-foreground">
              Updated <span className="font-mono-ui">{frontMatter.updated}</span>
            </span>
          ) : null}
        </div>
      ) : null}
      {sources.length > 0 ? (
        <details data-testid="wiki-sources" className="mt-2 text-[12px]">
          <summary className="cursor-pointer text-muted-foreground">Sources ({sources.length})</summary>
          <ul className="m-0 mt-1 list-disc pl-5">
            {sources.map((source, i) => (
              <li key={`${source}-${i}`} className="break-all">
                {isWebLink(source) ? (
                  <a href={source} target="_blank" rel="noreferrer" className="text-primary hover:underline">
                    {source}
                  </a>
                ) : (
                  <span className="font-mono-ui">{source}</span>
                )}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </header>
  )
}
