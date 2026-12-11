// The wiki tab's Stage binding (PAN-6388, WI-6e). Gives WikiView a source,
// the tab's Back/Forward history (the doc history the code pane Preview
// uses), and the deck actions: Edit this page and raw/ sources open beside
// the tab (D6, D10); Full viewer opens /knowledge, in a new browser tab when
// the wiki tab sits in its own window (D18).

import { useDocHistoryStore, selectCanStep } from '../../lib/docHistory'
import styles from '../Stage/stage.module.css'
import { useStageDeck } from '../Stage/StageDeckContext'
import type { PaneWrapperProps } from '../Stage/types'
import { openPath } from '../home/advanced/homeLinks'
import { navigateWikiPane } from './openWikiPane'
import { toExplorerPath } from './wikiModel'
import { explorerWikiSource } from './wikiSource'
import { WikiExtractControl } from './WikiExtractControl'
import { WikiView } from './WikiView'

const EDIT_TITLE = 'Open this page in the editor'
const KNOWLEDGE_EDIT_TITLE = 'Opens read-only. Edit a bundle with /okf author.'

export function WikiPane({ pane, ctx }: PaneWrapperProps) {
  const deck = useStageDeck()
  const canBack = useDocHistoryStore(selectCanStep(pane.paneId, 'back'))
  const canForward = useDocHistoryStore(selectCanStep(pane.paneId, 'forward'))
  const rootId = pane.wikiRootId
  if (!rootId) {
    return (
      <div className={styles.placeholder} data-testid="wiki-pane-empty">
        <div className={styles.placeholderTitle}>No wiki</div>
      </div>
    )
  }

  const basePath = pane.wikiBasePath ?? ''
  // Cached per (root, base path) in wikiSource.ts, so its identity is stable.
  const source = explorerWikiSource(rootId, basePath)
  const shownPath = pane.wikiPath ?? ''

  const onNavigate = (path: string, fragment?: string) => {
    if (path !== shownPath) useDocHistoryStore.getState().push(pane.paneId, { path: shownPath })
    navigateWikiPane(ctx.workspaceId, pane.paneId, path, fragment)
  }
  const step = (direction: 'back' | 'forward') => {
    const entry = useDocHistoryStore.getState().step(pane.paneId, direction, { path: shownPath })
    if (entry) navigateWikiPane(ctx.workspaceId, pane.paneId, entry.path)
  }
  const openBeside = deck?.openBeside
  const onEdit = openBeside
    ? (path: string) => {
        openBeside({ rootId, path: toExplorerPath(basePath, path), view: 'edit', besidePaneId: pane.paneId })
      }
    : undefined
  const onOpenSource = openBeside
    ? (path: string) => {
        openBeside({ rootId, path: toExplorerPath(basePath, path), preview: true, besidePaneId: pane.paneId })
      }
    : undefined
  // D18: in a pane window, openPath would navigate the window itself away from its tab.
  const onOpenFullViewer = ctx.workspaceId.startsWith('popout:')
    ? () => {
        window.open('/knowledge', '_blank', 'noopener')
      }
    : () => openPath('/knowledge')

  const conversationBeside = deck?.conversationBeside?.(pane.paneId)
  const toolbarExtra =
    pane.wikiBundle === true && pane.wikiKind === 'okf' && conversationBeside !== undefined ? (
      <WikiExtractControl
        source={source}
        rootId={rootId}
        wikiPath={pane.wikiPath}
        deckKey={ctx.workspaceId}
        conversationBeside={conversationBeside}
      />
    ) : undefined

  return (
    <WikiView
      source={source}
      label={pane.label}
      kind={pane.wikiKind ?? 'karpathy'}
      path={pane.wikiPath}
      fragment={pane.wikiFragment}
      nonce={pane.wikiNonce}
      onNavigate={onNavigate}
      history={{ canBack, canForward, onBack: () => step('back'), onForward: () => step('forward') }}
      onEdit={onEdit}
      editTitle={rootId.startsWith('knowledge:') ? KNOWLEDGE_EDIT_TITLE : EDIT_TITLE}
      onOpenSource={onOpenSource}
      onOpenFullViewer={onOpenFullViewer}
      toolbarExtra={toolbarExtra}
    />
  )
}
