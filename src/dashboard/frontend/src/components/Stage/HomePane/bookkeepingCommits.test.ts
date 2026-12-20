import { describe, expect, it } from 'vitest'
import { isBookkeepingCommit } from './bookkeepingCommits'

describe('isBookkeepingCommit (PAN-6898)', () => {
  it.each([
    'chore(workspace): backlog sequence',
    'chore(orders): add PAN-1 to 2026-12-19-intake',
    'chore(workspace): flywheel state',
    'chore(workspace): flywheel report',
    'chore(workspace): order book adds PAN-1 as a PAN-2 prerequisite',
  ])('counts %j as bookkeeping', (subject) => {
    expect(isBookkeepingCommit({ subject })).toBe(true)
  })

  it.each([
    'chore(workspace): skill overrides for PAN-1',
    'chore(workspace): record the gource player decision',
    'docs(workspace): PAN-1 backlog sequencing strategy PRD (#6399)',
    'chore(orders): drop the legacy table (#12)',
    'chore: release 0.97.0',
    'PAN-1: add order books (#3)',
  ])('counts %j as work', (subject) => {
    expect(isBookkeepingCommit({ subject })).toBe(false)
  })
})
