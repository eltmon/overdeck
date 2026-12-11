import type { ExplorerReadFileResult } from '@overdeck/contracts'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WatchListener } from '../../explorer/watch/explorer-watch-hub'

const mocks = vi.hoisted(() => ({
  wikiIndex: vi.fn(),
  wikiRoots: vi.fn(),
  readFile: vi.fn(),
  searchContent: vi.fn(),
  subscribeExplorerWatch: vi.fn(),
  listener: null as WatchListener | null,
}))

vi.mock('../wiki-rpc', () => ({ wikiIndex: mocks.wikiIndex, wikiRoots: mocks.wikiRoots }))
vi.mock('../../explorer/explorer-rpc', () => ({ readFile: mocks.readFile, searchContent: mocks.searchContent }))
vi.mock('../../explorer/watch/explorer-watch-hub', () => ({ subscribeExplorerWatch: mocks.subscribeExplorerWatch }))

const { explorerWikiSource } = await import('../wikiSource')

function fileResult(kind: ExplorerReadFileResult['kind'], text?: string): ExplorerReadFileResult {
  return { kind, ...(text !== undefined ? { text } : {}), size: 1, mtimeMs: 0, signature: 's', lang: 'markdown', writable: false }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.listener = null
  mocks.subscribeExplorerWatch.mockImplementation((_rootId: string, listener: WatchListener) => {
    mocks.listener = listener
    return () => {}
  })
})

describe('explorerWikiSource', () => {
  it('returns the same source object for the same root and base path', () => {
    const a = explorerWikiSource('project:p', 'docs/wiki')
    expect(explorerWikiSource('project:p', 'docs/wiki')).toBe(a)
    expect(explorerWikiSource('project:p', 'knowledge')).not.toBe(a)
    expect(a.key).toBe('project:p\u0000docs/wiki')
  })

  it('index asks for the scan of the wiki', async () => {
    mocks.wikiIndex.mockResolvedValue({ kind: 'okf', home: 'index.md', pages: [], links: [], toc: null })
    await explorerWikiSource('knowledge:p', '').index()
    expect(mocks.wikiIndex).toHaveBeenCalledWith('knowledge:p', '')
  })

  it('readPage reads the explorer path under the base path', async () => {
    mocks.readFile.mockResolvedValue(fileResult('text', '# A\n'))
    await expect(explorerWikiSource('project:p', 'docs/wiki').readPage('wiki/a.md')).resolves.toBe('# A\n')
    expect(mocks.readFile).toHaveBeenCalledWith('project:p', 'docs/wiki/wiki/a.md')
  })

  it('readPage rejects a binary file', async () => {
    mocks.readFile.mockResolvedValue(fileResult('binary'))
    await expect(explorerWikiSource('project:p', 'docs/wiki').readPage('raw/x.pdf')).rejects.toThrow(
      'This file cannot be shown as a page.',
    )
  })

  it('search scopes to the base path, keeps Markdown files and returns wiki paths', async () => {
    mocks.searchContent.mockResolvedValue({
      matches: [
        { path: 'docs/wiki/wiki/a.md', line: 3, column: 1, preview: 'alpha here' },
        { path: 'docs/wiki/raw/data.json', line: 1, column: 1, preview: '"alpha"' },
        { path: 'docs/wiki/notes.markdown', line: 2, column: 4, preview: 'an alpha' },
      ],
      truncated: false,
    })
    const hits = await explorerWikiSource('project:p', 'docs/wiki').search('alpha')
    expect(mocks.searchContent).toHaveBeenCalledWith({
      rootId: 'project:p',
      query: 'alpha',
      scopePath: 'docs/wiki',
      regex: false,
      caseSensitive: false,
      limit: 200,
    })
    expect(hits).toEqual([
      { path: 'wiki/a.md', line: 3, preview: 'alpha here' },
      { path: 'notes.markdown', line: 2, preview: 'an alpha' },
    ])
  })

  it('search with an empty query calls nothing', async () => {
    await expect(explorerWikiSource('project:p', 'docs/wiki').search('  ')).resolves.toEqual([])
    expect(mocks.searchContent).not.toHaveBeenCalled()
  })

  it('docLocation names the explorer path of a page', () => {
    expect(explorerWikiSource('project:p', 'docs/wiki').docLocation('wiki/a.md')).toEqual({
      rootId: 'project:p',
      path: 'docs/wiki/wiki/a.md',
    })
  })

  it('subscribe fires for a change inside the wiki and not for one outside', () => {
    const onChange = vi.fn()
    explorerWikiSource('project:p', 'docs/wiki').subscribe(onChange)
    expect(mocks.subscribeExplorerWatch).toHaveBeenCalledWith('project:p', expect.any(Function))
    mocks.listener?.({ kind: 'events', events: [{ kind: 'update', path: 'src/main.ts' }] })
    expect(onChange).not.toHaveBeenCalled()
    mocks.listener?.({ kind: 'events', events: [{ kind: 'update', path: 'docs/wiki/wiki/a.md' }] })
    expect(onChange).toHaveBeenCalledTimes(1)
    mocks.listener?.({ kind: 'events', events: [{ kind: 'rename', path: 'src/a.md', oldPath: 'docs/wiki/a.md' }] })
    expect(onChange).toHaveBeenCalledTimes(2)
  })

  it('subscribe fires on resync', () => {
    const onChange = vi.fn()
    explorerWikiSource('project:p', 'docs/wiki').subscribe(onChange)
    mocks.listener?.({ kind: 'resync' })
    expect(onChange).toHaveBeenCalledTimes(1)
  })
})
