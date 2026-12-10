import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { WikiPageHeader } from '../WikiPageHeader'

describe('WikiPageHeader', () => {
  it('renders the title and badges for type, area and each tag in that order', () => {
    render(
      <WikiPageHeader
        title="Agent message delivery"
        frontMatter={{ type: 'Module', area: 'backend', tags: ['tmux', 'pty'], sources: [] }}
      />,
    )
    expect(screen.getByRole('heading', { level: 1, name: 'Agent message delivery' })).toBeInTheDocument()
    expect(screen.getAllByTestId('wiki-badge').map((b) => b.textContent)).toEqual(['Module', 'backend', 'tmux', 'pty'])
  })

  it('shows Updated with the date', () => {
    render(<WikiPageHeader title="T" frontMatter={{ tags: [], sources: [], updated: '2026-12-10' }} />)
    expect(screen.getByTestId('wiki-page-header').textContent).toContain('Updated 2026-12-10')
  })

  it('renders a collapsed Sources list with links for http sources and text for others', () => {
    render(
      <WikiPageHeader
        title="T"
        frontMatter={{ tags: [], sources: ['https://example.com/spec', 'docs/ROLES.md'] }}
      />,
    )
    const details = screen.getByTestId('wiki-sources')
    expect(details.tagName).toBe('DETAILS')
    expect(details).not.toHaveAttribute('open')
    expect(details.querySelector('summary')?.textContent).toBe('Sources (2)')
    const link = screen.getByRole('link', { name: 'https://example.com/spec' })
    expect(link).toHaveAttribute('href', 'https://example.com/spec')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noreferrer')
    expect(screen.getByText('docs/ROLES.md').tagName).not.toBe('A')
  })

  it('renders no Sources list when sources is empty', () => {
    render(<WikiPageHeader title="T" frontMatter={{ tags: [], sources: [] }} />)
    expect(screen.queryByTestId('wiki-sources')).toBeNull()
    expect(screen.queryAllByTestId('wiki-badge')).toHaveLength(0)
  })
})
