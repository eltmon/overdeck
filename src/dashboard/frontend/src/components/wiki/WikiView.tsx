// The wiki surface (PAN-6388, WI-6d): sidebar, toolbar with history and
// breadcrumb, the page with its front matter header, Previous/Next and
// Backlinks. Reads everything through a WikiSource (D11) and reports
// navigation to its host; it imports nothing from the Stage or the pane
// store (NFR-5), so another host can reuse it.

import { useEffect, useRef, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, ArrowRight } from 'lucide-react'

import { DocLinkNavigatorProvider, type DocLinkNavigator } from '../chat/docLinkNavigation'
import { SectionLinkProvider } from '../chat/MarkdownDocHeading'
import { MarkdownTab } from '../CommandDeck/ZoneCOverviewTabs/MarkdownTab'
import { splitFrontMatter } from '../../lib/frontMatter'
import { hasSection, sectionAnchors } from '../../lib/markdownSectionAnchors'
import { findHeadingBySlug } from '../../lib/remarkHeadingSlugs'
import { WikiPageHeader } from './WikiPageHeader'
import { WikiSidebar } from './WikiSidebar'
import type { WikiSource } from './wikiSource'
import {
  backlinksOf,
  breadcrumbOf,
  conceptIdOf,
  isRawSource,
  previousNext,
  stripNavFooter,
  titleOf,
  toWikiPath,
} from './wikiModel'

export interface WikiViewProps {
  source: WikiSource
  label: string
  kind: 'karpathy' | 'okf'
  /** The page shown; empty or undefined = the home page. */
  path: string | undefined
  fragment?: string
  nonce?: number
  onNavigate(path: string, fragment?: string): void
  history: { canBack: boolean; canForward: boolean; onBack(): void; onForward(): void }
  /** Open the current page for editing; absent hides the button. */
  onEdit?: (path: string) => void
  editTitle?: string
  /** Open a file under raw/ beside the view; absent leaves such links to the default. */
  onOpenSource?: (path: string) => void
  /** Open a file of the wiki that is not a page (an attachment, or a link with a line number); absent leaves such links to the default. */
  onOpenFile?: (path: string) => void
  /** Open the full viewer; absent hides the link. */
  onOpenFullViewer?: () => void
  /** Extra toolbar controls, rendered to the left of Edit this page (PAN-6405); absent in the standalone viewer. */
  toolbarExtra?: ReactNode
}

const MARKDOWN_FILE = /\.(md|mdx|markdown)$/i
const NO_FRONT_MATTER = { tags: [], sources: [] }
export const TOOL_BUTTON =
  'inline-flex h-7 items-center gap-1 rounded-md border border-border px-2 text-[12px] text-foreground hover:bg-muted disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent'
const LINK_BUTTON = 'text-left text-[13px] text-primary hover:underline'

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function WikiView({
  source,
  label,
  kind,
  path,
  fragment,
  nonce,
  onNavigate,
  history,
  onEdit,
  editTitle,
  onOpenSource,
  onOpenFile,
  onOpenFullViewer,
  toolbarExtra,
}: WikiViewProps) {
  const queryClient = useQueryClient()
  const indexQuery = useQuery({ queryKey: ['wiki-index', source.key], queryFn: () => source.index() })
  const index = indexQuery.data
  const currentPath = path || index?.home || ''
  const pageQuery = useQuery({
    queryKey: ['wiki-page', source.key, currentPath],
    queryFn: () => source.readPage(currentPath),
    enabled: index !== undefined && currentPath !== '',
  })
  const text = pageQuery.data

  // FR-16: a change to a file of the wiki refreshes the index and the page.
  useEffect(
    () =>
      source.subscribe(() => {
        void queryClient.invalidateQueries({ queryKey: ['wiki-index', source.key] })
        void queryClient.invalidateQueries({ queryKey: ['wiki-page', source.key] })
      }),
    [source, queryClient],
  )

  // Scroll to the heading a link named, once per nonce; a new page with no
  // heading starts at the top. A refetch of the same page keeps the scroll.
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const scrolledNonce = useRef<number | undefined | null>(null)
  const toppedPath = useRef<string | null>(null)
  useEffect(() => {
    const body = bodyRef.current
    if (!body || text === undefined) return
    if (fragment) {
      if (scrolledNonce.current === nonce) return
      scrolledNonce.current = nonce
      toppedPath.current = currentPath
      const heading = findHeadingBySlug(body, fragment)
      if (heading) heading.scrollIntoView({ block: 'start' })
      else body.scrollTop = 0
      return
    }
    if (toppedPath.current === currentPath) return
    toppedPath.current = currentPath
    body.scrollTop = 0
  }, [fragment, nonce, text, currentPath])

  if (indexQuery.isPending) {
    return <div className="p-4 text-[12px] text-muted-foreground">Loading wiki…</div>
  }
  if (indexQuery.isError || !index) {
    return (
      <div role="alert" className="p-4 text-[12px] text-destructive">
        {messageOf(indexQuery.error)}
      </div>
    )
  }

  const displayed = text !== undefined && index.toc ? stripNavFooter(text) : text
  const missingSection =
    fragment && displayed !== undefined && !pageQuery.isError && !pageQuery.isPending &&
    !hasSection(sectionAnchors(splitFrontMatter(displayed).content), fragment)
      ? fragment
      : null

  // D6: a page of the wiki navigates in place; a raw/ source opens beside;
  // any other file of the wiki goes to onOpenFile when the host gives one.
  const linkNavigator: DocLinkNavigator = {
    openFile: (target) => {
      const location = source.docLocation('')
      if (!location || target.rootId !== location.rootId) return false
      const wikiPath = toWikiPath(location.path, target.path)
      if (wikiPath === null) return false
      if (isRawSource(wikiPath)) {
        if (!onOpenSource) return false
        onOpenSource(wikiPath)
        return true
      }
      if (MARKDOWN_FILE.test(wikiPath) && target.line === undefined) {
        onNavigate(wikiPath, target.fragment)
        return true
      }
      if (!onOpenFile) return false
      onOpenFile(wikiPath)
      return true
    },
  }

  const page = index.pages.find((p) => p.path === currentPath)
  const { previous, next } = previousNext(index, currentPath)
  const backlinks = backlinksOf(index, currentPath)
  const crumbs = breadcrumbOf(currentPath)

  return (
    <div data-testid="wiki-view" className="flex h-full min-h-0 w-full">
      <aside className="w-[260px] shrink-0 overflow-y-auto border-r border-border">
        <WikiSidebar
          index={index}
          currentPath={currentPath}
          onNavigate={(target) => onNavigate(target)}
          onSearch={(query) => source.search(query)}
        />
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <div data-testid="wiki-toolbar" className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1.5">
          <button type="button" aria-label="Back" className={TOOL_BUTTON} disabled={!history.canBack} onClick={history.onBack}>
            <ArrowLeft size={14} />
          </button>
          <button
            type="button"
            aria-label="Forward"
            className={TOOL_BUTTON}
            disabled={!history.canForward}
            onClick={history.onForward}
          >
            <ArrowRight size={14} />
          </button>
          <div data-testid="wiki-breadcrumb" className="min-w-0 flex-1 truncate text-[12px] text-muted-foreground">
            <span className="text-foreground">{label}</span>
            {crumbs.map((crumb, i) => (
              <span key={`${crumb}-${i}`}>
                <span aria-hidden="true"> › </span>
                <span className={i === crumbs.length - 1 ? 'text-foreground' : undefined}>{crumb}</span>
              </span>
            ))}
          </div>
          {toolbarExtra}
          {onEdit ? (
            <button type="button" className={TOOL_BUTTON} title={editTitle} onClick={() => onEdit(currentPath)}>
              Edit this page
            </button>
          ) : null}
          {onOpenFullViewer && kind === 'okf' ? (
            <button type="button" className={TOOL_BUTTON} onClick={onOpenFullViewer}>
              Full viewer
            </button>
          ) : null}
        </div>
        <div ref={bodyRef} className="min-h-0 flex-1 overflow-y-auto">
          <DocLinkNavigatorProvider value={linkNavigator}>
            <WikiPageHeader
              title={page ? page.title : titleOf(index, currentPath)}
              frontMatter={page ? page.frontMatter : NO_FRONT_MATTER}
            />
            {missingSection ? (
              <p
                role="status"
                data-testid="wiki-section-missing"
                className="mx-4 mb-2 rounded-md border border-border px-3 py-2 text-[13px] text-muted-foreground"
              >
                Section <code>#{missingSection}</code> was not found on this page. It may have been renamed or removed.
              </p>
            ) : null}
            {pageQuery.isError ? (
              <p role="alert" className="px-4 text-[13px] text-destructive">
                Couldn't open {currentPath}: {messageOf(pageQuery.error)}
              </p>
            ) : (
              <SectionLinkProvider
                value={kind === 'okf' ? { addressFor: (id) => `${conceptIdOf(currentPath)}#${id}` } : null}
              >
                <MarkdownTab
                  body={displayed}
                  isLoading={pageQuery.isPending}
                  docLocation={source.docLocation(currentPath)}
                  frontMatter="hidden"
                />
              </SectionLinkProvider>
            )}
            {previous || next ? (
              <div data-testid="wiki-prev-next" className="mx-4 mt-2 flex justify-between gap-4 border-t border-border py-3">
                {previous ? (
                  <button type="button" className={LINK_BUTTON} onClick={() => onNavigate(previous.path)}>
                    ← {previous.title}
                  </button>
                ) : (
                  <span />
                )}
                {next ? (
                  <button type="button" className={`${LINK_BUTTON} text-right`} onClick={() => onNavigate(next.path)}>
                    {next.title} →
                  </button>
                ) : null}
              </div>
            ) : null}
            {backlinks.length > 0 ? (
              <section data-testid="wiki-backlinks" className="mx-4 mb-4 mt-2 border-t border-border pt-3">
                <h2 className="eyebrow m-0 mb-1">Backlinks</h2>
                <ul className="m-0 list-none p-0">
                  {backlinks.map((link) => (
                    <li key={link.path}>
                      <button type="button" className={LINK_BUTTON} onClick={() => onNavigate(link.path)}>
                        {link.title}
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
          </DocLinkNavigatorProvider>
        </div>
      </div>
    </div>
  )
}
