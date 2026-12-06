import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { MarkdownDocImage, MarkdownDocSource, type DocAssetLocation } from '../MarkdownDocAssets'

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
