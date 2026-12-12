/**
 * PAN-5812 WI-7: with caching on, detectAwaitingInputForAgent returns null
 * without a tmux capture when the shared session snapshot does not name the
 * agent. `cache: false` callers always capture.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  capturePane: vi.fn(async () => ''),
  snapshot: new Set<string>(),
}))
vi.mock('../tmux.js', () => ({ capturePane: mocks.capturePane }))
vi.mock('../tmux-session-snapshot.js', () => ({
  tmuxSessionNameSnapshot: vi.fn(async () => mocks.snapshot),
}))
vi.mock('../terminal-backends/select.js', () => ({ hostTerminalBackendName: vi.fn(async () => 'tmux') }))
vi.mock('../terminal-backends/agent-pane-io.js', () => ({
  resolveAgentPaneIo: vi.fn(async (id: string) => ({
    backend: 'tmux',
    read: (lines: number) => mocks.capturePane(id, lines),
  })),
}))

import { detectAwaitingInputForAgent } from '../agent-input-detection.js'

const QUESTION_PANE = `
● Bash(git status)
  ⎿  Run git status in the workspace

Do you want to proceed?
❯ 1. Yes
  2. Yes, allow all Bash commands in /tmp/project
  3. No
`

beforeEach(() => {
  mocks.capturePane.mockReset()
  mocks.capturePane.mockResolvedValue(QUESTION_PANE)
  mocks.snapshot.clear()
})

describe('detectAwaitingInputForAgent capture gate (PAN-5812)', () => {
  it('returns null without capturing when the snapshot lacks the agent (ac1)', async () => {
    await expect(detectAwaitingInputForAgent('agent-absent')).resolves.toBeNull()
    expect(mocks.capturePane).not.toHaveBeenCalled()
  })

  it('captures and detects when the snapshot names the agent (ac2)', async () => {
    mocks.snapshot.add('agent-present')
    const detection = await detectAwaitingInputForAgent('agent-present')
    expect(detection).toMatchObject({ reason: 'tool_permission' })
    expect(mocks.capturePane).toHaveBeenCalledTimes(1)
  })

  it('does not cache the early null: the agent is captured once the snapshot names it', async () => {
    await expect(detectAwaitingInputForAgent('agent-late')).resolves.toBeNull()
    mocks.snapshot.add('agent-late')
    await expect(detectAwaitingInputForAgent('agent-late')).resolves.toMatchObject({ reason: 'tool_permission' })
    expect(mocks.capturePane).toHaveBeenCalledTimes(1)
  })

  it('shares one capture between two concurrent cached calls for a present agent', async () => {
    mocks.snapshot.add('agent-concurrent')
    const [a, b] = await Promise.all([
      detectAwaitingInputForAgent('agent-concurrent'),
      detectAwaitingInputForAgent('agent-concurrent'),
    ])
    expect(a).toMatchObject({ reason: 'tool_permission' })
    expect(b).toEqual(a)
    expect(mocks.capturePane).toHaveBeenCalledTimes(1)
  })

  it('captures with cache: false even when the snapshot lacks the agent (ac3)', async () => {
    const detection = await detectAwaitingInputForAgent('agent-uncached', { cache: false })
    expect(detection).toMatchObject({ reason: 'tool_permission' })
    expect(mocks.capturePane).toHaveBeenCalledTimes(1)
  })
})
