import type { WikiIndexResult, WikiPage, WikiRef } from '@overdeck/contracts'
import { describe, expect, it } from 'vitest'
import {
  backlinksOf,
  breadcrumbOf,
  conceptIdOf,
  conceptPagePath,
  isRawSource,
  pagesByFolder,
  previousNext,
  readingOrder,
  stripNavFooter,
  titleOf,
  toExplorerPath,
  toWikiPath,
  wikiContaining,
} from '../wikiModel'

function page(path: string, title: string): WikiPage {
  return { path, title, frontMatter: { tags: [], sources: [] } }
}

const pages = [page('wiki/a.md', 'Alpha'), page('wiki/b.md', 'Beta'), page('wiki/cross/c.md', 'Gamma')]

const index: WikiIndexResult = {
  kind: 'karpathy',
  home: 'index.md',
  pages,
  links: [
    { from: 'wiki/a.md', to: 'wiki/b.md', line: 3 },
    { from: 'wiki/b.md', to: 'wiki/cross/c.md', line: 4 },
    { from: 'index.md', to: 'wiki/a.md', line: 2 },
    { from: 'index.md', to: 'wiki/a.md', line: 5 },
    { from: 'wiki/toc.md', to: 'wiki/b.md', line: 7 },
  ],
  toc: {
    path: 'wiki/toc.md',
    parts: [
      {
        title: 'Basics',
        intro: '',
        entries: [
          { number: 1, title: 'Alpha', path: 'wiki/a.md', description: '', line: 5 },
          { number: 2, title: 'Beta', path: 'wiki/b.md', description: '', line: 6 },
        ],
      },
      {
        title: 'More',
        intro: '',
        entries: [{ number: 3, title: 'Gamma', path: 'wiki/cross/c.md', description: '', line: 10 }],
      },
    ],
  },
}

const noToc: WikiIndexResult = { ...index, toc: null }

describe('path conversions', () => {
  it('toExplorerPath joins the base folder and the wiki path', () => {
    expect(toExplorerPath('knowledge', '')).toBe('knowledge')
    expect(toExplorerPath('', 'a.md')).toBe('a.md')
    expect(toExplorerPath('knowledge', 'wiki/a.md')).toBe('knowledge/wiki/a.md')
  })

  it('toWikiPath strips the base folder or returns null outside it', () => {
    expect(toWikiPath('', 'a.md')).toBe('a.md')
    expect(toWikiPath('knowledge', 'knowledge/a.md')).toBe('a.md')
    expect(toWikiPath('knowledge', 'src/a.md')).toBeNull()
    expect(toWikiPath('knowledge', 'knowledge-old/a.md')).toBeNull()
    expect(toWikiPath('knowledge', 'knowledge')).toBe('')
  })
})

describe('wikiContaining', () => {
  const wikis: WikiRef[] = [
    { rootId: 'project:p', basePath: 'docs', kind: 'karpathy', label: 'docs' },
    { rootId: 'project:p', basePath: 'docs/wiki', kind: 'karpathy', label: 'wiki' },
    { rootId: 'issue:PAN-1', basePath: 'docs/wiki/deep', kind: 'karpathy', label: 'deep' },
  ]

  it('wikiContaining picks the deepest wiki', () => {
    expect(wikiContaining(wikis, 'project:p', 'docs/wiki/deep/a.md')?.basePath).toBe('docs/wiki')
    expect(wikiContaining(wikis, 'project:p', 'docs/a.md')?.basePath).toBe('docs')
  })

  it('wikiContaining returns null outside every wiki of the root', () => {
    expect(wikiContaining(wikis, 'project:p', 'src/a.md')).toBeNull()
  })
})

describe('readingOrder', () => {
  it('readingOrder follows the reading path', () => {
    expect(readingOrder(index).map((e) => e.path)).toEqual(['wiki/a.md', 'wiki/b.md', 'wiki/cross/c.md'])
  })

  it('readingOrder sorts by path with no reading path', () => {
    const shuffled = { ...noToc, pages: [pages[2], pages[0], pages[1]] }
    expect(readingOrder(shuffled)).toEqual([
      { path: 'wiki/a.md', title: 'Alpha' },
      { path: 'wiki/b.md', title: 'Beta' },
      { path: 'wiki/cross/c.md', title: 'Gamma' },
    ])
  })
})

describe('previousNext', () => {
  it('previousNext at the first, a middle and the last page', () => {
    expect(previousNext(index, 'wiki/a.md')).toEqual({ next: { path: 'wiki/b.md', title: 'Beta' } })
    expect(previousNext(index, 'wiki/b.md')).toEqual({
      previous: { path: 'wiki/a.md', title: 'Alpha' },
      next: { path: 'wiki/cross/c.md', title: 'Gamma' },
    })
    expect(previousNext(index, 'wiki/cross/c.md')).toEqual({ previous: { path: 'wiki/b.md', title: 'Beta' } })
  })

  it('previousNext is empty for a page the reading path does not list', () => {
    expect(previousNext(index, 'wiki/other.md')).toEqual({})
    expect(previousNext(noToc, 'wiki/b.md')).toEqual({})
  })
})

describe('backlinksOf', () => {
  it('backlinksOf lists distinct sources sorted by title', () => {
    expect(backlinksOf(index, 'wiki/a.md')).toEqual([{ path: 'index.md', title: 'Index' }])
    expect(backlinksOf(index, 'wiki/b.md')).toEqual([
      { path: 'wiki/a.md', title: 'Alpha' },
      { path: 'wiki/toc.md', title: 'Reading path' },
    ])
  })
})

describe('breadcrumbOf', () => {
  it('breadcrumbOf splits folders', () => {
    expect(breadcrumbOf('wiki/cross/people.md')).toEqual(['wiki', 'cross', 'people.md'])
    expect(breadcrumbOf('index.md')).toEqual(['index.md'])
  })
})

describe('pagesByFolder', () => {
  it('pagesByFolder puts root pages first', () => {
    const groups = pagesByFolder([page('z/b.md', 'B'), page('top.md', 'Top'), page('a/x.md', 'X'), page('z/a.md', 'A')])
    expect(groups.map((g) => g.folder)).toEqual(['', 'a', 'z'])
    expect(groups[2].pages.map((p) => p.title)).toEqual(['A', 'B'])
  })
})

describe('titleOf', () => {
  it('titleOf names the home page Index', () => {
    expect(titleOf(index, 'index.md')).toBe('Index')
    expect(titleOf(index, 'wiki/toc.md')).toBe('Reading path')
    expect(titleOf(index, 'wiki/a.md')).toBe('Alpha')
    expect(titleOf(index, 'raw/notes/x.md')).toBe('x.md')
  })
})

describe('stripNavFooter', () => {
  it('stripNavFooter removes the footer and keeps the body', () => {
    const text = [
      '# Page',
      '',
      'Body text.',
      '',
      '<!-- NAV:BEGIN -->',
      '---',
      'Previous: [Title](rel/path.md) | [Contents](rel/toc.md) | Next: [Title](rel/path.md)',
      '<!-- NAV:END -->',
      '',
    ].join('\n')
    expect(stripNavFooter(text)).toBe('# Page\n\nBody text.\n')
  })

  it('stripNavFooter keeps a footer shown inside a code fence', () => {
    const text = '# Page\n\n```\n<!-- NAV:BEGIN -->\n<!-- NAV:END -->\n```\n'
    expect(stripNavFooter(text)).toBe(text)
  })
})

describe('isRawSource', () => {
  it('isRawSource is true only under raw/', () => {
    expect(isRawSource('raw/notes/x.md')).toBe(true)
    expect(isRawSource('raw')).toBe(true)
    expect(isRawSource('rawish.md')).toBe(false)
    expect(isRawSource('wiki/raw/a.md')).toBe(false)
  })
})

describe('conceptIdOf', () => {
  it('drops the Markdown suffix', () => {
    expect(conceptIdOf('capture/log.md')).toBe('capture/log')
  })
})

describe('conceptPagePath', () => {
  it('appends .md when there is no Markdown suffix', () => {
    expect(conceptPagePath('capture/log')).toBe('capture/log.md')
  })

  it('drops a leading slash', () => {
    expect(conceptPagePath('/a.md')).toBe('a.md')
  })
})
