import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { useImageLightboxStore } from '../ImageLightbox'
import type { DocHost } from '../docHost'
import { MarkdownDocImage, MarkdownDocSource, docAssetUrl, type DocAssetLocation } from '../MarkdownDocAssets'

const docLocation: DocAssetLocation = { rootId: 'project:overdeck', path: 'README.md' }

describe('MarkdownDocImage', () => {
  it('points a relative img at the download route', () => {
    render(<MarkdownDocImage docLocation={docLocation} src="logo/overdeck-light.svg" alt="Overdeck" width="300" />)
    const img = screen.getByRole('img', { name: 'Overdeck' })
    expect(img).toHaveAttribute(
      'src',
      '/api/explorer/download?root=project%3Aoverdeck&path=logo%2Foverdeck-light.svg&inline=1',
    )
    expect(img).toHaveAttribute('width', '300')
    expect(img.className.split(' ')).toEqual(expect.arrayContaining(['inline', 'max-w-full']))
  })

  it('keeps an https img src', () => {
    render(<MarkdownDocImage docLocation={docLocation} src="https://img.shields.io/badge/x.svg" alt="Badge" />)
    expect(screen.getByRole('img', { name: 'Badge' })).toHaveAttribute('src', 'https://img.shields.io/badge/x.svg')
  })

  it('drops an outside or root-absolute src', () => {
    render(<MarkdownDocImage docLocation={docLocation} src="../x.png" alt="Outside" />)
    expect(screen.getByRole('img', { name: 'Outside' })).not.toHaveAttribute('src')

    render(<MarkdownDocImage docLocation={docLocation} src="/api/x" alt="Absolute" />)
    expect(screen.getByRole('img', { name: 'Absolute' })).not.toHaveAttribute('src')
  })
})

describe('MarkdownDocImage click to enlarge (PAN-6400)', () => {
  afterEach(() => {
    useImageLightboxStore.getState().close()
  })

  it('a click on a located image opens the lightbox with its url and alt', () => {
    render(<MarkdownDocImage docLocation={docLocation} src="assets/diagrams/demo/demo-01.svg" alt="A box and an arrow" />)
    const img = screen.getByRole('img', { name: 'A box and an arrow' })
    expect(img).toHaveAttribute('title', 'Click to enlarge')
    expect(img.className.split(' ')).toContain('cursor-zoom-in')

    fireEvent.click(img)

    expect(useImageLightboxStore.getState().image).toEqual({
      src: '/api/explorer/download?root=project%3Aoverdeck&path=assets%2Fdiagrams%2Fdemo%2Fdemo-01.svg&inline=1',
      alt: 'A box and an arrow',
    })
  })

  it('an image inside a link does not open the lightbox', () => {
    render(
      <a href="#target" onClick={(e) => e.preventDefault()}>
        <MarkdownDocImage docLocation={docLocation} src="https://img.shields.io/badge/x.svg" alt="Badge" />
      </a>,
    )

    fireEvent.click(screen.getByRole('img', { name: 'Badge' }))

    expect(useImageLightboxStore.getState().image).toBeNull()
  })

  it('an image with no resolvable url has no click handler', () => {
    render(<MarkdownDocImage docLocation={docLocation} src="../outside.png" alt="Outside" />)
    const img = screen.getByRole('img', { name: 'Outside' })
    expect(img).not.toHaveAttribute('title')
    expect(img.className.split(' ')).not.toContain('cursor-zoom-in')

    fireEvent.click(img)

    expect(useImageLightboxStore.getState().image).toBeNull()
  })
})

describe('MarkdownDocSource', () => {
  it('rewrites a two-candidate srcset and keeps media', () => {
    render(
      <picture>
        <MarkdownDocSource
          docLocation={docLocation}
          srcSet="a.png 1x, b.png 2x"
          media="(prefers-color-scheme: dark)"
        />
      </picture>,
    )
    const source = document.querySelector('source')
    expect(source).not.toBeNull()
    expect(source).toHaveAttribute(
      'srcset',
      '/api/explorer/download?root=project%3Aoverdeck&path=a.png&inline=1 1x, /api/explorer/download?root=project%3Aoverdeck&path=b.png&inline=1 2x',
    )
    expect(source).toHaveAttribute('media', '(prefers-color-scheme: dark)')
  })

  it('omits srcset when no candidate resolves', () => {
    render(
      <picture>
        <MarkdownDocSource docLocation={docLocation} srcSet="/abs.png" />
      </picture>,
    )
    const source = document.querySelector('source')
    expect(source).not.toBeNull()
    expect(source).not.toHaveAttribute('srcset')
  })
})

describe('docAssetUrl with a doc host (PAN-6403)', () => {
  const host: DocHost = {
    linkTarget: async () => 'file',
    assetUrl: (_rootId, path) => `/api/asset?path=${encodeURIComponent(path)}`,
    externalAssets: false,
    resolvesFilePaths: false,
  }

  it("docAssetUrl uses the doc host's asset URL for a path inside the root", () => {
    expect(docAssetUrl(docLocation, 'logo/x.svg', host)).toBe('/api/asset?path=logo%2Fx.svg')
  })

  it('docAssetUrl drops a remote URL when the host allows no external assets', () => {
    expect(docAssetUrl(docLocation, 'https://example.com/x.png', host)).toBeUndefined()
    expect(docAssetUrl(docLocation, 'https://example.com/x.png', { ...host, externalAssets: true })).toBe(
      'https://example.com/x.png',
    )
  })

  it('docAssetUrl keeps a remote URL with no doc host', () => {
    expect(docAssetUrl(docLocation, 'https://example.com/x.png')).toBe('https://example.com/x.png')
    expect(docAssetUrl(docLocation, 'logo/x.svg')).toBe(
      '/api/explorer/download?root=project%3Aoverdeck&path=logo%2Fx.svg&inline=1',
    )
  })
})
