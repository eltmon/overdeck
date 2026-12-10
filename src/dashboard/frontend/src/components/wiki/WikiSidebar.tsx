// The wiki tab's sidebar (PAN-6388, D5, D9): a search box (runs on Enter, no
// debounce timer), Home, and either the reading path in parts or, with no
// reading path, the pages grouped by folder. Reads nothing from the Stage or
// the stores (NFR-5).

import { useRef, useState, type FormEvent } from 'react'
import type { WikiIndexResult } from '@overdeck/contracts'

import type { WikiSearchHit } from './wikiSource'
import { pagesByFolder, titleOf } from './wikiModel'

export interface WikiSidebarProps {
  index: WikiIndexResult
  currentPath: string
  onNavigate(path: string): void
  onSearch(query: string): Promise<WikiSearchHit[]>
}

type SearchState =
  | { kind: 'idle' }
  | { kind: 'searching' }
  | { kind: 'hits'; hits: WikiSearchHit[] }
  | { kind: 'error'; message: string }

const ROW = 'list-row block w-full truncate rounded-sm px-2 py-1 text-left text-[12px] text-foreground'
const HEADING = 'eyebrow mb-1 mt-3 px-2'

function NavButton({ path, currentPath, onNavigate, children }: {
  path: string
  currentPath: string
  onNavigate(path: string): void
  children: string
}) {
  const current = path === currentPath
  return (
    <button
      type="button"
      title={children}
      aria-current={current ? 'page' : undefined}
      className={`${ROW} ${current ? 'bg-muted font-medium' : ''}`}
      onClick={() => onNavigate(path)}
    >
      {children}
    </button>
  )
}

export function WikiSidebar({ index, currentPath, onNavigate, onSearch }: WikiSidebarProps) {
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState<SearchState>({ kind: 'idle' })
  // Only the latest search may set the results.
  const searchSeq = useRef(0)

  const submit = (event: FormEvent) => {
    event.preventDefault()
    const seq = ++searchSeq.current
    if (query.trim() === '') {
      setSearch({ kind: 'idle' })
      return
    }
    setSearch({ kind: 'searching' })
    onSearch(query).then(
      (hits) => {
        if (seq === searchSeq.current) setSearch({ kind: 'hits', hits })
      },
      (error: unknown) => {
        if (seq === searchSeq.current) {
          setSearch({ kind: 'error', message: error instanceof Error ? error.message : String(error) })
        }
      },
    )
  }

  const changeQuery = (value: string) => {
    setQuery(value)
    if (value === '') {
      searchSeq.current++
      setSearch({ kind: 'idle' })
    }
  }

  return (
    <nav aria-label="Wiki contents" data-testid="wiki-sidebar" className="flex flex-col gap-1 p-2">
      <form role="search" onSubmit={submit}>
        <input
          type="search"
          aria-label="Search this wiki"
          placeholder="Search this wiki"
          value={query}
          onChange={(event) => changeQuery(event.target.value)}
          className="w-full rounded-md border border-border bg-background px-2 py-1 text-[12px] text-foreground placeholder:text-muted-foreground"
        />
      </form>
      {search.kind === 'idle' ? (
        <>
          <NavButton path={index.home} currentPath={currentPath} onNavigate={onNavigate}>
            Home
          </NavButton>
          {index.toc ? (
            <>
              {index.toc.parts.map((part, partIndex) => (
                <div key={`${part.title}-${partIndex}`}>
                  {part.title ? <h3 className={HEADING}>{part.title}</h3> : null}
                  {part.entries.map((entry) => (
                    <NavButton key={`${entry.number}-${entry.path}`} path={entry.path} currentPath={currentPath} onNavigate={onNavigate}>
                      {`${entry.number}. ${entry.title}`}
                    </NavButton>
                  ))}
                </div>
              ))}
              <div className="mt-3">
                <NavButton path={index.toc.path} currentPath={currentPath} onNavigate={onNavigate}>
                  Reading path
                </NavButton>
              </div>
            </>
          ) : (
            pagesByFolder(index.pages).map((group) => (
              <div key={group.folder || '.'}>
                {group.folder ? <h3 className={`${HEADING} font-mono-ui normal-case`}>{group.folder}</h3> : null}
                {group.pages.map((page) => (
                  <NavButton key={page.path} path={page.path} currentPath={currentPath} onNavigate={onNavigate}>
                    {page.title}
                  </NavButton>
                ))}
              </div>
            ))
          )}
        </>
      ) : search.kind === 'searching' ? (
        <p className="px-2 py-1 text-[12px] text-muted-foreground">Searching…</p>
      ) : search.kind === 'error' ? (
        <p role="alert" className="px-2 py-1 text-[12px] text-destructive">
          {search.message}
        </p>
      ) : search.hits.length === 0 ? (
        <p className="px-2 py-1 text-[12px] text-muted-foreground">No matches</p>
      ) : (
        <ul data-testid="wiki-search-hits" className="m-0 list-none p-0">
          {search.hits.map((hit) => (
            <li key={`${hit.path}:${hit.line}`}>
              <button type="button" className={`${ROW} whitespace-normal`} onClick={() => onNavigate(hit.path)}>
                <span className="font-medium">{titleOf(index, hit.path)}</span>
                <span className="text-muted-foreground"> — {hit.preview.trim()}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </nav>
  )
}
