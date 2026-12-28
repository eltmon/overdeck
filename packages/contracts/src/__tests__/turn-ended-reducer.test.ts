/** PAN-7710: `turnEndedAt` records a real turn end; a session start and a compaction report `idle` too. */
import { describe, expect, it } from 'vitest'
import { Schema } from 'effect'

import { DomainEvent } from '../events'
import { applyEvent, INITIAL_READ_MODEL_STATE } from '../event-reducers'

const AGENT_ID = 'planning-pan-1'
type Step = readonly [type: string, payload: Record<string, unknown>]

const at = (index: number) => new Date(Date.UTC(2026, 11, 28, 0, 0, index)).toISOString()

function snapshotAfter(steps: readonly Step[]) {
  let state = INITIAL_READ_MODEL_STATE
  steps.forEach(([type, payload], index) => {
    const event = Schema.decodeUnknownSync(DomainEvent)({ type, sequence: index + 1, timestamp: at(index), payload: { agentId: AGENT_ID, ...payload } })
    state = applyEvent(state, event)
  })
  return state.agentRuntimeById[AGENT_ID]!
}

const activity = (value: string, hookName?: string): Step => ['agent.activity_changed', { activity: value, ...(hookName ? { hookName } : {}) }]
const session = (claudeSessionId: string | null): Step => ['agent.model_set', { model: 'm', claudeSessionId }]
const ended = [session('s1'), activity('idle', 'Stop')] as const

describe('turnEndedAt reducer (PAN-7710)', () => {
  it.each([['Stop'], ['Notification'], [undefined]])('idle with hook %s sets it', (hookName) => {
    expect(snapshotAfter([activity('working', 'PostToolUse'), activity('idle', hookName)]).turnEndedAt).toBe(at(1))
  })

  it.each<[string, Step]>([
    ['idle from SessionStart', activity('idle', 'SessionStart')],
    ['idle from PostCompact', activity('idle', 'PostCompact')],
    ['working from PreCompact', activity('working', 'PreCompact')],
    ['a resume of the same session', session('s1')],
    ['a message from the agent', ['agent.message_received', { direction: 'from_agent', source: 'user' }]],
    ['agent.stopped', ['agent.stopped', { issueId: 'PAN-1' }]],
  ])('%s leaves it as it was', (_name, step) => {
    expect(snapshotAfter([...ended, step]).turnEndedAt).toBe(at(1))
    expect(snapshotAfter([session('s1'), step])).not.toHaveProperty('turnEndedAt')
  })

  it.each<[string, Step]>([
    ['work', activity('working', 'UserPromptSubmit')],
    ['work without a hook', activity('working')],
    ['thinking', ['agent.thinking_started', { lastToolAt: at(0) }]],
    ['a message to the agent', ['agent.message_received', { direction: 'to_agent', source: 'user' }]],
    ['another session', session('s2')],
    ['a session that was reset', session(null)],
  ])('%s takes it away, key and all', (_name, step) => {
    expect(snapshotAfter([...ended, step])).not.toHaveProperty('turnEndedAt')
  })
})
