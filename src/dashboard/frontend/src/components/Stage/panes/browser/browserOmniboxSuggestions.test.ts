import { describe, expect, it } from 'vitest'

import { browserTestSnapshot } from '../../../../test-utils/browserChrome'
import { buildOmniboxSuggestions, inlineCompletion } from './browserOmniboxSuggestions'

// PAN-6039 (WI-21, FR-2): the omnibox's suggestion rows.

const entry = (url: string, title = '', id = url) => ({
  entryId: id,
  url,
  title,
  projectKey: null,
  profileId: 'default',
  visitCount: 1,
  lastVisitedAt: '2026-12-05T00:00:00.000Z',
  favicon: null,
})

const base = {
  ownerTabs: [],
  shownTabId: 'tab-1',
  devServers: [],
  searchEngine: 'duckduckgo' as const,
  searchUrl: 'https://duckduckgo.com/?q=loc',
}

describe('omnibox suggestions', () => {
  it('orders inline completion, switch to tab, history, dev servers and search, at most 8', () => {
    const history = Array.from({ length: 9 }, (_, index) => entry(`http://local-${index}.test/`, `Local ${index}`))
    const rows = buildOmniboxSuggestions({
      ...base,
      text: 'loc',
      history: [entry('http://localhost:5173/', 'App'), ...history],
      ownerTabs: [browserTestSnapshot({ tabId: 'tab-2', navStatus: { _tag: 'Success', url: 'http://localhost:3000/', title: 'Docs' } })],
      devServers: [{ label: 'web', url: 'http://localhost:5173', port: 5173 }],
    })
    expect(rows).toHaveLength(8)
    expect(rows.map((row) => row.kind)).toEqual(['inline', 'switch', 'history', 'history', 'history', 'history', 'history', 'search'])
    expect(rows[0]).toMatchObject({ completion: 'localhost:5173' })
    expect(rows.at(-1)).toMatchObject({ title: 'Search DuckDuckGo for “loc”', url: 'https://duckduckgo.com/?q=loc' })
  })

  it('completes typed text to a history URL, ignoring scheme and www', () => {
    expect(inlineCompletion('git', [entry('https://www.github.com/eltmon')])?.completion).toBe('github.com/eltmon')
    expect(inlineCompletion('two words', [entry('https://two.test/')])).toBeNull()
    expect(inlineCompletion('', [entry('https://a.test/')])).toBeNull()
  })

  it('shows the dev servers that match and never the shown tab', () => {
    const rows = buildOmniboxSuggestions({
      ...base,
      text: 'web',
      history: [],
      ownerTabs: [browserTestSnapshot({ tabId: 'tab-1', navStatus: { _tag: 'Success', url: 'https://web.test/', title: 'Web' } })],
      devServers: [{ label: 'web', url: 'http://localhost:5173', port: 5173 }],
    })
    expect(rows.map((row) => row.kind)).toEqual(['server', 'search'])
    expect(buildOmniboxSuggestions({ ...base, text: '  ', history: [] })).toEqual([])
  })
})
