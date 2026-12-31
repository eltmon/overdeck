/** PAN-6887: the option rules of the Start an issue dialog. */
import { describe, expect, it } from 'vitest'
import type { DerivedIssueState, Issue } from '../../../types'
import type { ProjectFeature } from '../../CommandDeck/ProjectTree/feature-types'
import { buildIssueOptions, createRowLabel, parseProjectIssueId } from './startIssueOptions'

type State = DerivedIssueState['state']

function issue(identifier: string, overrides: Record<string, unknown> = {}): Issue {
  return { id: identifier, identifier, title: `${identifier} title`, status: 'Todo', priority: 0, labels: [], url: '', createdAt: '', updatedAt: '', ...overrides } as Issue
}

const feature = (issueId: string, title = `${issueId} feature`) => ({ issueId, title }) as ProjectFeature

function build(input: { query?: string; issues?: Issue[]; features?: ProjectFeature[]; derived?: Record<string, State>; active?: string[]; prefixes?: string[]; elsewhere?: string[] }) {
  return buildIssueOptions({
    query: input.query ?? '',
    prefixes: input.prefixes ?? ['PAN'],
    issues: input.issues ?? [],
    features: input.features ?? [],
    derivedById: Object.fromEntries(Object.entries(input.derived ?? {}).map(([id, state]) => [id, { issueId: id, state }])),
    activeIssueIds: new Set(input.active ?? []),
    isElsewhere: (issueId) => input.elsewhere?.includes(issueId) ?? false,
  })
}

const ids = (result: ReturnType<typeof build>) => result.options.map((option) => option.issueId)

describe('parseProjectIssueId', () => {
  it('accepts only the project prefixes, in any case, with or without the hyphen', () => {
    expect(parseProjectIssueId(' pan-12 ', ['PAN'])).toBe('PAN-12')
    expect(parseProjectIssueId('pan12', ['PAN'])).toBe('PAN-12')
    expect(parseProjectIssueId('us123', ['US'])).toBe('US123')
    expect(parseProjectIssueId('GPT-5', ['PAN'])).toBeNull()
    expect(parseProjectIssueId('PAN-12 crash', ['PAN'])).toBeNull()
    expect(parseProjectIssueId('12', ['PAN'])).toBeNull()
  })
})

it('finds a ticket whose home is another project only by its exact ID (PAN-7807)', () => {
  const input = { issues: [issue('PAN-1'), issue('PAN-2')], elsewhere: ['PAN-2'] }
  expect(ids(build(input))).toEqual(['PAN-1'])
  expect(ids(build({ ...input, query: 'title' }))).toEqual(['PAN-1'])
  expect(ids(build({ ...input, query: 'pan-2' }))).toEqual(['PAN-2'])
})

it('opens an epic, and does not list it for an empty query (PAN-8078)', () => {
  const input = {
    issues: [issue('PAN-1', { labels: ['epic'] }), issue('PAN-2', { title: '[EPIC] Maps' }), issue('PAN-3')],
    features: [feature('PAN-4', '[EPIC] Only in the tree')],
    derived: { 'PAN-1': 'planned', 'PAN-2': 'backlog' } as Record<string, State>,
  }
  expect(ids(build(input))).toEqual(['PAN-3'])
  for (const query of ['PAN-1', 'PAN-2', 'PAN-4']) {
    expect(build({ ...input, query }).options[0]).toMatchObject({ issueId: query, outcome: 'open' })
  }
})

describe('buildIssueOptions: one row of the state table', () => {
  const cases: Array<[string, { derived?: State; canonical?: string; hasPlan?: boolean; active?: boolean }, { state: string; outcome: string; listed: boolean } | null]> = [
    ['derived merged', { derived: 'merged' }, null],
    ['derived closed', { derived: 'closed' }, null],
    ['tracker done', { canonical: 'done' }, null],
    ['tracker canceled', { canonical: 'canceled' }, null],
    ['verifying on main', { canonical: 'verifying_on_main' }, null],
    ['derived in-review', { derived: 'in-review' }, { state: 'in review', outcome: 'open', listed: false }],
    ['changes requested', { derived: 'changes-requested' }, { state: 'in review', outcome: 'open', listed: false }],
    ['ready to merge', { derived: 'ready' }, { state: 'in review', outcome: 'open', listed: false }],
    ['derived working', { derived: 'working' }, { state: 'in progress', outcome: 'open', listed: false }],
    ['planned with an active agent', { derived: 'planned', active: true }, { state: 'in progress', outcome: 'open', listed: false }],
    ['planned', { derived: 'planned' }, { state: 'planned', outcome: 'start', listed: true }],
    ['parked with a plan', { derived: 'parked', hasPlan: true }, { state: 'planned', outcome: 'start', listed: false }],
    ['parked without a plan', { derived: 'parked' }, { state: 'not planned', outcome: 'plan', listed: false }],
    ['backlog, although the tracker says in progress', { derived: 'backlog', canonical: 'in_progress' }, { state: 'not planned', outcome: 'plan', listed: true }],
    ['tracker in review only', { canonical: 'in_review' }, { state: 'in review', outcome: 'open', listed: false }],
    ['tracker in progress only', { canonical: 'in_progress' }, { state: 'in progress', outcome: 'open', listed: false }],
    ['nothing known', {}, { state: 'not planned', outcome: 'plan', listed: true }],
  ]

  it.each(cases)('%s', (_name, { derived, canonical, hasPlan, active }, expected) => {
    const input = {
      issues: [issue('PAN-1', { state: canonical, hasPlan })],
      derived: derived ? { 'PAN-1': derived } : undefined,
      active: active ? ['PAN-1'] : [],
    }
    const found = build({ ...input, query: 'title' }).options
    expect(found.map(({ state, outcome }) => ({ state, outcome }))).toEqual(expected ? [{ state: expected.state, outcome: expected.outcome }] : [])
    expect(ids(build(input))).toEqual(expected?.listed ? ['PAN-1'] : [])
  })

  it('opens an issue with an active agent in every derived state', () => {
    const states: State[] = ['backlog', 'parked', 'planned', 'working', 'in-review', 'changes-requested', 'ready', 'merged', 'closed']
    for (const derived of states) {
      const [option] = build({ query: 'PAN-1', issues: [issue('PAN-1')], derived: { 'PAN-1': derived }, active: ['PAN-1'] }).options
      expect(option, derived).toMatchObject({ issueId: 'PAN-1', outcome: 'open' })
    }
  })
})

describe('buildIssueOptions: lists', () => {
  it('lists planned issues first, then the newest, for an empty query', () => {
    const result = build({
      issues: [
        issue('PAN-1', { createdAt: '2026-12-01T00:00:00Z' }),
        issue('PAN-2', { createdAt: '2026-12-03T00:00:00Z' }),
        issue('PAN-3', { createdAt: '2026-11-01T00:00:00Z' }),
        issue('PAN-4', { createdAt: '2026-12-09T00:00:00Z' }),
      ],
      derived: { 'PAN-3': 'planned', 'PAN-4': 'working' },
    })
    expect(ids(result)).toEqual(['PAN-3', 'PAN-2', 'PAN-1'])
  })

  it('finds open issues of the project by title and leaves other projects out', () => {
    const issues = [
      issue('PAN-1', { title: 'Crash on start' }),
      issue('PAN-2', { title: 'Other' }),
      issue('PAN-3', { title: 'Old crash', state: 'done' }),
      issue('MIN-4', { title: 'Crash elsewhere' }),
    ]
    expect(ids(build({ query: ' CRASH ', issues }))).toEqual(['PAN-1'])
    expect(ids(build({ query: 'crash', issues, prefixes: ['PAN', 'MIN'] }))).toEqual(['MIN-4', 'PAN-1'])
  })

  it('puts the exact ID first, then IDs that start with the query, then the rest', () => {
    const issues = [
      issue('PAN-9', { title: 'Follow-up of PAN-12', createdAt: '2026-12-09T00:00:00Z' }),
      issue('PAN-123', { createdAt: '2026-12-08T00:00:00Z' }),
      issue('PAN-12', { createdAt: '2026-01-01T00:00:00Z' }),
    ]
    expect(ids(build({ query: 'pan-12', issues }))).toEqual(['PAN-12', 'PAN-123', 'PAN-9'])
    expect(ids(build({ query: 'pan12', issues }))).toEqual(['PAN-12'])
  })

  it('merges the store with the project features, and the store row wins', () => {
    const result = build({ query: 'PAN', issues: [issue('PAN-1')], features: [feature('pan-1'), feature('PAN-2')], derived: { 'PAN-2': 'planned' } })
    expect(result.options).toEqual([
      { issueId: 'PAN-2', title: 'PAN-2 feature', state: 'planned', outcome: 'start', loaded: true },
      { issueId: 'PAN-1', title: 'PAN-1 title', state: 'not planned', outcome: 'plan', loaded: true },
    ])
  })

  it('offers a typed ID that is not loaded, and treats a foreign ID as text', () => {
    expect(build({ query: 'pan-77', issues: [issue('PAN-1')] }).options).toEqual([
      { issueId: 'PAN-77', title: 'Not in the loaded list', state: null, outcome: 'plan', loaded: false },
    ])
    expect(build({ query: 'PAN-77', derived: { 'PAN-77': 'planned' } }).options[0]).toMatchObject({ state: 'planned', outcome: 'start', loaded: false })
    expect(build({ query: 'GPT-5', issues: [issue('PAN-1')] }).options).toEqual([])
  })

  it('opens a closed issue when its exact ID is typed', () => {
    expect(build({ query: 'PAN-1', issues: [issue('PAN-1', { state: 'done' })] }).options).toEqual([
      { issueId: 'PAN-1', title: 'PAN-1 title', state: null, outcome: 'open', loaded: true },
    ])
  })

  it('returns 50 options of 60 and says 10 are hidden', () => {
    const { options, hidden } = build({ query: 'title', issues: Array.from({ length: 60 }, (_, index) => issue(`PAN-${index + 1}`)) })
    expect([options.length, hidden]).toEqual([50, 10])
  })
})

describe('createRowLabel', () => {
  it('names the text unless it is empty or an ID of the project', () => {
    expect(createRowLabel('  Fix GPT-5 ', ['PAN'])).toBe('Create "Fix GPT-5"')
    expect(createRowLabel('GPT-5', ['PAN'])).toBe('Create "GPT-5"')
    expect(createRowLabel('pan-5', ['PAN'])).toBe('Create new issue')
    expect(createRowLabel(' ', ['PAN'])).toBe('Create new issue')
  })
})
