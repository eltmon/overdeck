import { afterEach, describe, it, expect, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { ProjectCommit } from '@overdeck/contracts'
import type { AgentsWorking } from '../../../lib/selectors/agentsWorking'
import type { NeedsYouItem, ProjectNeedsYou } from '../../../lib/selectors/needsYou'
import { HomeFacts, landedSummary, type HomeFactsProps } from './HomeFacts'

function agents(byRole: Partial<AgentsWorking['byRole']> = {}): AgentsWorking {
  const full = { planning: 0, building: 0, review: 0, test: 0, conversation: 0, other: 0, ...byRole }
  return { count: Object.values(full).reduce((a, b) => a + b, 0), byRole: full, rows: [] }
}

function commit(subject: string, i: number): ProjectCommit {
  return { sha: `sha${i}`, shortSha: `s${i}`, subject, authoredAt: '2026-11-15T09:00:00.000Z', by: { kind: 'unattributed' } }
}

function needsYouItem(ask: string): NeedsYouItem {
  return { key: 'issue:WFX-1', kind: 'issue', title: 'WFX-1', ask, open: vi.fn() }
}

function needs(asks: string[], outside = 0): ProjectNeedsYou {
  return { here: asks.map(needsYouItem), outside }
}

function landed(commits: ProjectCommit[]): HomeFactsProps['changes'] {
  return { data: { projectKey: 'wfx', branch: 'main', commits }, isLoading: false, isError: false }
}

function renderFacts(props: Partial<HomeFactsProps> = {}) {
  const handlers = {
    onAgents: vi.fn(),
    onNeedsYou: vi.fn(),
    onInReview: vi.fn(),
    onLanded: vi.fn(),
    onSpend: vi.fn(),
  }
  render(
    <HomeFacts
      agents={agents({ building: 1 })}
      needsYou={needs([])}
      inReview={{ count: 0, prNumbers: [] }}
      changes={landed([])}
      spend={{ week: 0, today: 0 }}
      spendUnavailable={false}
      spendError={false}
      {...handlers}
      {...props}
    />,
  )
  return handlers
}

function fact(label: string) {
  const el = screen.getByRole('button', { name: new RegExp(`^${label}`) })
  return {
    el,
    value: el.querySelector('[data-fact-value]') as HTMLElement,
    sub: el.querySelector('[data-fact-sub]') as HTMLElement,
  }
}

afterEach(() => {
  cleanup()
})

describe('HomeFacts (PAN-5294 G-D10, PAN-6898)', () => {
  it('renders the five fact labels', () => {
    renderFacts()
    const group = screen.getByRole('group', { name: 'Project facts' })
    for (const label of ['Agents working', 'Needs you', 'In review', 'Landed this week', 'Spend this week']) {
      const button = within(group).getByRole('button', { name: new RegExp(`^${label}: `) })
      expect(button).toHaveAttribute('data-fact', label)
      expect(button).toHaveAttribute('title', button.getAttribute('aria-label')!)
    }
  })

  it('counts agents working per D-9', () => {
    renderFacts({ agents: agents({ planning: 1, building: 2 }) })
    expect(fact('Agents working').value).toHaveTextContent('3')
    expect(fact('Agents working').sub).toHaveTextContent('1 planning · 2 building')
  })

  it('names every working role and says none right now at zero', () => {
    renderFacts({ agents: agents({ review: 1, test: 2, conversation: 1, other: 1 }) })
    expect(fact('Agents working').sub).toHaveTextContent('1 reviewing · 2 testing · 1 conversation · 1 other')
    cleanup()

    renderFacts({ agents: agents({ conversation: 2 }) })
    expect(fact('Agents working').sub).toHaveTextContent('2 conversations')
    cleanup()

    renderFacts({ agents: agents(), inReview: { count: 1, prNumbers: [] } })
    expect(fact('Agents working').value).toHaveTextContent('0')
    expect(fact('Agents working').sub).toHaveTextContent('none right now')
  })

  it.each([
    { asks: [], outside: 0, value: '0', caption: 'nothing waiting', name: 'Needs you: 0 need you. nothing waiting' },
    { asks: [], outside: 3, value: '0', caption: '3 outside this project', name: 'Needs you: 0 need you. 3 outside this project' },
    { asks: ['Approve the plan'], outside: 0, value: '1', caption: 'Approve the plan', name: 'Needs you: 1 needs you. Approve the plan' },
    {
      asks: ['Approve the plan', 'Answer it'],
      outside: 3,
      value: '2',
      caption: 'and 3 outside this project',
      name: 'Needs you: 2 need you, and 3 outside this project. Approve the plan',
    },
  ])('says what needs you here and outside: $name', ({ asks, outside, value, caption, name }) => {
    renderFacts({ needsYou: needs(asks, outside) })
    const el = screen.getByRole('button', { name })
    expect(el).toHaveAttribute('title', name)
    expect(fact('Needs you').value.textContent).toBe(value)
    expect(fact('Needs you').sub.textContent).toBe(caption)
    expect(fact('Needs you').value).toHaveClass(asks.length > 0 ? 'text-state-needs-you' : 'text-muted-foreground')
  })

  it('names the PRs in review', () => {
    renderFacts({ inReview: { count: 1, prNumbers: [5127] } })
    expect(fact('In review').sub).toHaveTextContent(/^#5127$/)
    cleanup()
    renderFacts({ inReview: { count: 2, prNumbers: [1, 2] } })
    expect(fact('In review').sub).toHaveTextContent(/^#1, #2$/)
    cleanup()
    renderFacts({ inReview: { count: 3, prNumbers: [1, 2, 3] } })
    expect(fact('In review').sub).toHaveTextContent('3 PRs')
    cleanup()
    renderFacts({ inReview: { count: 1, prNumbers: [] } })
    expect(fact('In review').value).toHaveTextContent('1')
    expect(fact('In review').sub).toHaveTextContent('—')
  })

  it('leaves bookkeeping commits out of Landed and counts those via PRs', () => {
    renderFacts({ changes: landed([
      commit('feat: thing (#1)', 1), commit('chore(workspace): backlog sequence', 2), commit('fix: direct', 3), commit('chore(orders): add PAN-1 to x', 4),
    ]) })
    expect(fact('Landed this week').value.textContent).toBe('2')
    expect(fact('Landed this week').sub).toHaveTextContent('this week · 1 via PRs')
    cleanup()

    renderFacts({ changes: landed([commit('a', 1), commit('b', 2)]) })
    expect(fact('Landed this week').sub.textContent).toBe('this week')
  })

  it('shows the filtered count as a lower bound at the 500-commit cap', () => {
    const commits = Array.from({ length: 500 }, (_, i) => commit(i < 200 ? 'chore(workspace): backlog sequence' : `fix: direct ${i}`, i))
    renderFacts({ changes: landed(commits) })
    expect(fact('Landed this week').value.textContent).toBe('300+')
  })

  it('says when Landed is loading or unavailable', () => {
    renderFacts({ changes: { isLoading: false, isError: true } })
    expect(fact('Landed this week').value).toHaveTextContent('–')
    expect(fact('Landed this week').sub).toHaveTextContent('unavailable')
    cleanup()

    renderFacts({ changes: { isLoading: true, isError: false } })
    expect(fact('Landed this week').value).toHaveTextContent('…')
  })

  it('shows spend in the cyan money color with today below', () => {
    renderFacts({ spend: { week: 412, today: 43 } })
    expect(fact('Spend this week').value).toHaveTextContent('$412.00')
    expect(fact('Spend this week').value).toHaveClass('text-signal-cost-foreground')
    expect(fact('Spend this week').sub).toHaveTextContent('this week · $43.00 today')
    expect(fact('Spend this week').el).toHaveAccessibleName('Spend this week: $412.00 spent. this week · $43.00 today')
    cleanup()

    renderFacts({ spend: null, spendUnavailable: true })
    expect(fact('Spend this week').value).toHaveTextContent('–')
    expect(fact('Spend this week').value).not.toHaveClass('text-signal-cost-foreground')
    expect(fact('Spend this week').sub).toHaveTextContent('needs an issue prefix')
  })

  it('shows – and could not be read when spend fails, even over stale data (PAN-5370)', () => {
    renderFacts({ spend: null, spendError: true })
    expect(fact('Spend this week').value).toHaveTextContent('–')
    expect(fact('Spend this week').value).not.toHaveClass('text-signal-cost-foreground')
    expect(fact('Spend this week').sub).toHaveTextContent('could not be read')
    cleanup()

    renderFacts({ spend: { week: 412, today: 43 }, spendError: true })
    expect(fact('Spend this week').value).toHaveTextContent('–')
    expect(fact('Spend this week').sub).toHaveTextContent('could not be read')
    cleanup()

    renderFacts({ spend: null, spendUnavailable: true, spendError: true })
    expect(fact('Spend this week').sub).toHaveTextContent('needs an issue prefix')
    cleanup()

    renderFacts({ spend: null })
    expect(fact('Spend this week').value).toHaveTextContent('…')
  })

  it('renders a large week spend compactly with the full value on hover (ac2)', () => {
    renderFacts({ spend: { week: 1265287.43, today: 43 } })
    const value = fact('Spend this week').value
    expect(value).toHaveTextContent('$1.27M')
    expect(value.querySelector('[title]')).toHaveAttribute('title', '$1,265,287')
  })

  it('calls each fact handler exactly once', () => {
    const h = renderFacts()
    fireEvent.click(fact('Agents working').el)
    fireEvent.click(fact('Needs you').el)
    fireEvent.click(fact('In review').el)
    fireEvent.click(fact('Landed this week').el)
    fireEvent.click(fact('Spend this week').el)
    expect(h.onAgents).toHaveBeenCalledTimes(1)
    expect(h.onNeedsYou).toHaveBeenCalledTimes(1)
    expect(h.onInReview).toHaveBeenCalledTimes(1)
    expect(h.onLanded).toHaveBeenCalledTimes(1)
    expect(h.onSpend).toHaveBeenCalledTimes(1)
  })

  it('shows no zero for In review while the project is not scanned yet (PAN-7251)', () => {
    renderFacts({ inReview: { count: 0, prNumbers: [], scan: 'waiting' } })
    expect(fact('In review').value.textContent).toBe('–')
    cleanup()
    renderFacts({ inReview: { count: 2, prNumbers: [1, 2], scan: 'waiting' } })
    expect(fact('In review').value.textContent).toBe('2')
    cleanup()
    renderFacts({ inReview: { count: 0, prNumbers: [], scan: 'waiting', keptAt: new Date(new Date().setHours(6, 12, 0, 0)).toISOString() } })
    expect(fact('In review').value.textContent).toBe('0')
    expect(fact('In review').sub.textContent).toBe('as of 06:12, being checked')
  })

  it('says that In review was not read on purpose (PAN-7681)', () => {
    renderFacts({ inReview: { count: 0, prNumbers: [], scan: 'deferred' } })
    expect(fact('In review').value.textContent).toBe('–')
    expect(fact('In review').sub.textContent).toBe('not read yet')
  })

  it('shows the known number at once, marked as not complete, while issues may be missing (PAN-7255)', () => {
    renderFacts({ agents: agents(), needsYouGap: 'waiting' })
    expect(fact('Needs you').value.textContent).toBe('–')
    expect(fact('Needs you').sub.textContent).toContain('not complete, still being read')
    cleanup()
    renderFacts({ agents: agents(), needsYouGap: 'failed' })
    expect(fact('Needs you').value.textContent).toBe('–')
    expect(fact('Needs you').sub.textContent).toContain('not complete, could not be read')
    cleanup()
    renderFacts({ needsYou: needs(['Answer me']), needsYouGap: 'failed' })
    expect(fact('Needs you').value.textContent).toBe('1+')
  })

  it('shows no number while the sources are read, also with known items (PAN-7795)', () => {
    renderFacts({ agents: agents({ building: 1 }), needsYou: needs(['Answer me'], 3), needsYouGap: 'reading' })
    expect(fact('Needs you').el).toHaveAttribute('title', 'Needs you: – need you. still being read')
    cleanup()
    // Also when the project has a gap of its own.
    for (const needsYouGap of ['partial', 'waiting', 'failed'] as const) {
      renderFacts({ agents: agents({ building: 1 }), needsYou: needs(['Answer me'], 3), needsYouGap, sourceMissing: true })
      expect(fact('Needs you').value.textContent).toBe('1+')
      expect(fact('Needs you').sub.textContent).toBe('and 3+ outside this project')
      cleanup()
    }
    renderFacts({ agents: agents({ building: 1 }), needsYouGap: 'partial' })
    expect(fact('Needs you').value.textContent).toBe('–')
    expect(fact('Needs you').sub.textContent).toBe('not complete, not everything could be read')
  })

  it('does not call a project quiet while it is not scanned yet (PAN-7251)', () => {
    renderFacts({ agents: agents(), inReview: { count: 0, prNumbers: [], scan: 'failed' } })
    expect(fact('In review').value.textContent).toBe('–')
  })
})

describe('HomeFacts quiet state (PAN-6898)', () => {
  const quiet: Partial<HomeFactsProps> = { agents: agents() }
  const sentence = () => screen.getByRole('group', { name: 'Project facts' }).textContent

  it('says all quiet in one sentence whose parts call the same handlers', () => {
    const h = renderFacts({ ...quiet, changes: landed([commit('chore(workspace): backlog sequence', 1)]) })
    expect(sentence()).toBe(
      'All quiet: no agents working, nothing needs you here, nothing in review, nothing landed this week, $0.00 spent.',
    )
    for (const [part, handler] of [
      ['no agents working', h.onAgents],
      ['nothing needs you here', h.onNeedsYou],
      ['nothing in review', h.onInReview],
      ['nothing landed this week', h.onLanded],
      ['$0.00 spent', h.onSpend],
    ] as const) {
      fireEvent.click(screen.getByRole('button', { name: part }))
      expect(handler).toHaveBeenCalledTimes(1)
    }
  })

  it.each([
    ['reading', 'still reading what needs you here'],
    ['partial', 'not everything that needs you here could be read'],
  ] as const)('keeps the band while the sources are %s, without a number (PAN-7795)', (needsYouGap, words) => {
    renderFacts({ ...quiet, needsYou: needs([], 3), needsYouGap })
    expect(sentence()).toContain('All quiet')
    expect(screen.getByRole('button', { name: words })).toHaveAttribute('data-fact', 'Needs you')
  })

  it('counts the items outside this project', () => {
    renderFacts({ ...quiet, needsYou: needs([], 3) })
    expect(screen.getByRole('button', { name: 'nothing needs you here (3 outside this project)' })).toBeInTheDocument()
  })

  it.each<[string, Partial<HomeFactsProps>]>([
    ['an agent works', { agents: agents({ conversation: 1 }) }],
    ['something needs you here', { needsYou: needs(['Approve the plan']) }],
    ['something is in review', { inReview: { count: 1, prNumbers: [] } }],
    ['a work commit landed', { changes: landed([commit('fix: thing', 1)]) }],
    ['Landed is loading', { changes: { isLoading: true, isError: false } }],
    ['Landed failed', { changes: { isLoading: false, isError: true } }],
    ['Landed failed over stale data', { changes: { ...landed([]), isError: true } }],
    ['Landed is at the cap', { changes: landed(Array.from({ length: 500 }, (_, i) => commit('chore(workspace): backlog sequence', i))) }],
  ])('shows the five figures when %s', (_, props) => {
    renderFacts({ ...quiet, ...props })
    expect(sentence()).not.toContain('All quiet')
    expect(screen.getAllByRole('button')).toHaveLength(5)
    expect(fact('Landed this week').value).toBeInTheDocument()
  })

  it.each<[string, Partial<HomeFactsProps>, string]>([
    ['loading', { spend: null }, 'nothing landed this week, spend is loading.'],
    ['failed', { spend: null, spendError: true }, 'nothing landed this week, spend could not be read.'],
    ['without a prefix', { spend: null, spendUnavailable: true }, 'nothing landed this week, spend unknown until the project has an issue prefix.'],
  ])('keeps the sentence with spend %s', (_, props, ending) => {
    const h = renderFacts({ ...quiet, ...props })
    expect(sentence()).toContain(ending)
    fireEvent.click(screen.getByRole('button', { name: /^spend/ }))
    expect(h.onSpend).toHaveBeenCalledTimes(1)
  })
})

describe('a project that was not checked lately (PAN-7680)', () => {
  const gap = { checked: 'checked 5 hours ago', failed: false }

  it('never says all quiet, and gives each zero its age', () => {
    renderFacts({ agents: agents(), gap })
    expect(screen.getByRole('group', { name: 'Project facts' }).textContent).not.toContain('All quiet')
    expect(fact('Needs you').value.textContent).toBe('0')
    expect(fact('Needs you').sub.textContent).toBe('checked 5 hours ago')
    expect(fact('In review').sub.textContent).toBe('checked 5 hours ago')
    expect(fact('Landed this week').sub.textContent).toBe('in the local copy')
    // Local facts.
    expect(fact('Agents working').sub.textContent).toBe('none right now')
    expect(fact('Spend this week').sub.textContent).toContain('this week')
  })

  it('says a failed check', () => {
    renderFacts({ agents: agents(), gap: { ...gap, failed: true }, needsYou: needs([], 3) })
    expect(fact('Needs you').sub.textContent).toBe('could not be checked')
    expect(fact('Needs you').el).toHaveAttribute('title', 'Needs you: 0 need you. could not be checked, and 3 outside this project')
    expect(fact('In review').sub.textContent).toBe('could not be checked')
  })

  it('leaves a number above zero, and what the scan says, as they are', () => {
    renderFacts({ gap, needsYou: needs(['Approve the plan']), inReview: { count: 1, prNumbers: [7] }, changes: landed([commit('fix: thing', 1)]) })
    expect(fact('Needs you').sub.textContent).toBe('Approve the plan')
    expect(fact('In review').sub.textContent).toBe('#7')
    expect(fact('Landed this week').sub.textContent).toBe('this week')
    cleanup()
    renderFacts({ gap, needsYouGap: 'waiting', inReview: { count: 0, prNumbers: [], scan: 'waiting' } })
    expect(fact('Needs you').sub.textContent).toBe('not complete, still being read')
    expect(fact('In review').sub.textContent).toBe('loading')
  })
})

describe('landedSummary', () => {
  it('counts a merge-button merge as via PRs (PAN-7629)', () => {
    renderFacts({ changes: landed([commit('Merge pull request #12 from owner/feature/pan-7', 1), commit('fix: direct', 2)]) })
    expect(fact('Landed this week').sub).toHaveTextContent('this week · 1 via PRs')
  })

  it('counts subjects that end in a PR number', () => {
    expect(landedSummary([commit('fix (#12)', 1), commit('fix #12', 2), commit('(#3) first', 3)])).toEqual({
      count: 3,
      viaPrs: 1,
      capped: false,
    })
  })
})
