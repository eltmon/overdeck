import type { WikiIndexResult, WikiPage } from '@overdeck/contracts'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { WikiSidebar } from '../WikiSidebar'

function page(path: string, title: string): WikiPage {
  return { path, title, frontMatter: { tags: [], sources: [] } }
}

const pages = [page('wiki/a.md', 'Alpha'), page('wiki/b.md', 'Beta'), page('top.md', 'Top')]

const withToc: WikiIndexResult = {
  kind: 'karpathy',
  home: 'index.md',
  pages,
  links: [],
  toc: {
    path: 'wiki/toc.md',
    parts: [
      { title: 'Basics', intro: '', entries: [{ number: 1, title: 'Alpha', path: 'wiki/a.md', description: '', line: 3 }] },
      { title: 'More', intro: '', entries: [{ number: 2, title: 'Beta', path: 'wiki/b.md', description: '', line: 6 }] },
    ],
  },
}

const noToc: WikiIndexResult = { ...withToc, toc: null }

function renderSidebar(index: WikiIndexResult, onSearch = vi.fn().mockResolvedValue([]), currentPath = 'wiki/b.md') {
  const onNavigate = vi.fn()
  render(<WikiSidebar index={index} currentPath={currentPath} onNavigate={onNavigate} onSearch={onSearch} />)
  return { onNavigate, onSearch }
}

function searchFor(text: string) {
  const input = screen.getByRole('searchbox', { name: 'Search this wiki' })
  fireEvent.change(input, { target: { value: text } })
  fireEvent.submit(input)
}

describe('WikiSidebar', () => {
  it('lists the reading path in parts with numbered entries and marks the current page with aria-current', () => {
    const { onNavigate } = renderSidebar(withToc)
    expect(screen.getByRole('heading', { name: 'Basics' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'More' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '1. Alpha' })).not.toHaveAttribute('aria-current')
    expect(screen.getByRole('button', { name: '2. Beta' })).toHaveAttribute('aria-current', 'page')
    expect(screen.queryByRole('button', { name: 'Top' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Reading path' }))
    expect(onNavigate).toHaveBeenCalledWith('wiki/toc.md')
    fireEvent.click(screen.getByRole('button', { name: 'Home' }))
    expect(onNavigate).toHaveBeenCalledWith('index.md')
  })

  it('lists pages grouped by folder when there is no reading path', () => {
    const { onNavigate } = renderSidebar(noToc)
    expect(screen.getByRole('heading', { name: 'wiki' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reading path' })).toBeNull()
    const titles = screen.getAllByRole('button').map((b) => b.textContent)
    expect(titles).toEqual(['Home', 'Top', 'Alpha', 'Beta'])
    fireEvent.click(screen.getByRole('button', { name: 'Alpha' }))
    expect(onNavigate).toHaveBeenCalledWith('wiki/a.md')
  })

  it('Enter in the search box shows the hits and a click navigates', async () => {
    const onSearch = vi.fn().mockResolvedValue([{ path: 'wiki/a.md', line: 4, preview: '  the alpha text  ' }])
    const { onNavigate } = renderSidebar(withToc, onSearch)
    searchFor('alpha')
    expect(onSearch).toHaveBeenCalledTimes(1)
    expect(onSearch).toHaveBeenCalledWith('alpha')
    const hit = await screen.findByRole('button', { name: 'Alpha — the alpha text' })
    fireEvent.click(hit)
    expect(onNavigate).toHaveBeenCalledWith('wiki/a.md')
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } })
    expect(screen.getByRole('button', { name: '1. Alpha' })).toBeInTheDocument()
  })

  it('shows No matches for an empty result and the error text for a rejected search', async () => {
    const onSearch = vi.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('Not a git repository'))
    renderSidebar(withToc, onSearch)
    searchFor('zzz')
    expect(await screen.findByText('No matches')).toBeInTheDocument()
    searchFor('yyy')
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Not a git repository'))
  })
})
