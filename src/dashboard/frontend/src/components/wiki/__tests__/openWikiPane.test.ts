import type { WikiRef } from '@overdeck/contracts'
import { beforeEach, describe, expect, it } from 'vitest'
import { selectActivePaneId, selectPanesForWorkspace, usePanesStore } from '../../../lib/panesStore'
import { navigateWikiPane, openWikiPane } from '../openWikiPane'

const WS = 'PAN-6388'

const wikiPanes = () => selectPanesForWorkspace(WS)(usePanesStore.getState()).filter((p) => p.paneType === 'wiki')

const docs: WikiRef = { rootId: 'project:p', basePath: 'docs/wiki', kind: 'karpathy', label: 'wiki' }
const bundle: WikiRef = { rootId: 'project:p', basePath: 'knowledge', kind: 'okf', label: 'knowledge' }
const bundleRef: WikiRef = { ...bundle, bundle: true }

beforeEach(() => {
  localStorage.clear()
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
  usePanesStore.getState().ensureHome(WS)
})

describe('openWikiPane', () => {
  it("adds a wiki tab with the wiki's label", () => {
    const id = openWikiPane(WS, docs)
    const [pane] = wikiPanes()
    expect(pane).toMatchObject({
      paneId: id,
      paneType: 'wiki',
      label: 'wiki',
      wikiRootId: 'project:p',
      wikiBasePath: 'docs/wiki',
      wikiKind: 'karpathy',
    })
    expect(pane.wikiPath).toBeUndefined()
    expect(selectActivePaneId(WS)(usePanesStore.getState())).toBe(id)
  })

  it('a second open of the same wiki focuses the tab and moves it to the page', () => {
    const first = openWikiPane(WS, docs)
    usePanesStore.getState().setActivePane(WS, selectPanesForWorkspace(WS)(usePanesStore.getState())[0].paneId)
    const second = openWikiPane(WS, docs, 'wiki/a.md')
    expect(second).toBe(first)
    expect(wikiPanes()).toHaveLength(1)
    expect(wikiPanes()[0].wikiPath).toBe('wiki/a.md')
    expect(wikiPanes()[0].wikiNonce).toBeGreaterThan(0)
    expect(selectActivePaneId(WS)(usePanesStore.getState())).toBe(first)
  })

  it('two wikis of one root get two tabs', () => {
    const a = openWikiPane(WS, docs)
    const b = openWikiPane(WS, bundle)
    expect(a).not.toBe(b)
    expect(wikiPanes().map((p) => p.wikiBasePath)).toEqual(['docs/wiki', 'knowledge'])
  })

  it('a bundle wiki opens a tab with wikiBundle', () => {
    openWikiPane(WS, bundleRef)
    expect(wikiPanes()[0].wikiBundle).toBe(true)
  })

  it('a plain wiki opens a tab whose wikiBundle is false', () => {
    openWikiPane(WS, docs)
    expect(wikiPanes()[0].wikiBundle).toBe(false)
  })

  it('reopening a stored bundle tab that lacks the flag sets wikiBundle', () => {
    openWikiPane(WS, bundle)
    expect(wikiPanes()[0].wikiBundle).toBe(false)
    openWikiPane(WS, bundleRef)
    expect(wikiPanes()).toHaveLength(1)
    expect(wikiPanes()[0].wikiBundle).toBe(true)
  })
})

describe('navigateWikiPane', () => {
  it('navigateWikiPane sets the path, the fragment and a new nonce', () => {
    const id = openWikiPane(WS, docs, 'wiki/a.md')
    const before = wikiPanes()[0].wikiNonce ?? 0
    navigateWikiPane(WS, id, 'wiki/b.md', 'usage')
    const [pane] = wikiPanes()
    expect(pane.wikiPath).toBe('wiki/b.md')
    expect(pane.wikiFragment).toBe('usage')
    expect(pane.wikiNonce).toBeGreaterThan(before)
  })
})
