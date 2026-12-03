import { describe, expect, it } from 'vitest'

import { resolveDocAsset, rewriteSrcSet } from '../markdownDocAssets'

describe('resolveDocAsset', () => {
  it('resolves a sibling path from a root file', () => {
    expect(resolveDocAsset('README.md', 'logo/overdeck-light.svg')).toEqual({
      kind: 'inside',
      path: 'logo/overdeck-light.svg',
    })
  })

  it("resolves against the file's folder", () => {
    expect(resolveDocAsset('docs/guide.md', 'img/a.png')).toEqual({ kind: 'inside', path: 'docs/img/a.png' })
    expect(resolveDocAsset('docs/guide.md', '../logo/x.svg')).toEqual({ kind: 'inside', path: 'logo/x.svg' })
    expect(resolveDocAsset('docs/guide.md', './a.png?raw=true')).toEqual({ kind: 'inside', path: 'docs/a.png' })
  })

  it('decodes percent-escapes', () => {
    expect(resolveDocAsset('README.md', 'my%20logo.png')).toEqual({ kind: 'inside', path: 'my logo.png' })
  })

  it('keeps http and https unchanged', () => {
    expect(resolveDocAsset('README.md', 'https://img.shields.io/badge/x.svg')).toEqual({
      kind: 'external',
      url: 'https://img.shields.io/badge/x.svg',
    })
    expect(resolveDocAsset('README.md', 'HTTP://e.com/a.png')).toEqual({
      kind: 'external',
      url: 'HTTP://e.com/a.png',
    })
  })

  it('drops unsafe and unresolvable URLs', () => {
    expect(resolveDocAsset('README.md', '')).toEqual({ kind: 'drop' })
    expect(resolveDocAsset('README.md', undefined)).toEqual({ kind: 'drop' })
    expect(resolveDocAsset('README.md', '#x')).toEqual({ kind: 'drop' })
    expect(resolveDocAsset('README.md', '/logo.svg')).toEqual({ kind: 'drop' })
    expect(resolveDocAsset('README.md', '//cdn.example.com/a.png')).toEqual({ kind: 'drop' })
    expect(resolveDocAsset('README.md', '/api/explorer/download?root=other&path=secret')).toEqual({ kind: 'drop' })
    expect(resolveDocAsset('README.md', 'data:image/png;base64,AAA')).toEqual({ kind: 'drop' })
    expect(resolveDocAsset('README.md', 'javascript:alert(1)')).toEqual({ kind: 'drop' })
    expect(resolveDocAsset('README.md', 'C:\\a.png')).toEqual({ kind: 'drop' })
    expect(resolveDocAsset('docs/guide.md', '../../x.png')).toEqual({ kind: 'drop' })
    expect(resolveDocAsset('README.md', './')).toEqual({ kind: 'drop' })
  })
})

describe('rewriteSrcSet', () => {
  it('rewrites every srcset candidate and keeps descriptors', () => {
    expect(rewriteSrcSet('a.png 1x, b.png 2x', (u) => `/x/${u}`)).toBe('/x/a.png 1x, /x/b.png 2x')
    expect(rewriteSrcSet('a.png 300w,b.png 600w', (u) => `/x/${u}`)).toBe('/x/a.png 300w, /x/b.png 600w')
  })

  it('drops srcset candidates the mapper rejects', () => {
    const mapper = (u: string) => (u === 'bad.png' ? undefined : `/x/${u}`)
    expect(rewriteSrcSet('bad.png 1x, ok.png 2x', mapper)).toBe('/x/ok.png 2x')
    expect(rewriteSrcSet('bad.png 1x, bad.png 2x', mapper)).toBeUndefined()
    expect(rewriteSrcSet(undefined, mapper)).toBeUndefined()
    expect(rewriteSrcSet('', mapper)).toBeUndefined()
  })
})
