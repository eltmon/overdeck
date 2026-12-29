/**
 * PAN-5685: on a Herdr host, detectAwaitingInputForAgent reads only a pane
 * the shared live inventory lists, through readHerdrPaneText(…, 'visible'),
 * and never falls back to tmux for a polled (cached) call. An uncached call
 * reads through resolveAgentPaneIo.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  listLiveAgentPanes: vi.fn(async (): Promise<any> => null),
  readHerdrPaneText: vi.fn(async (): Promise<string> => ''),
  resolveAgentPaneIo: vi.fn(async (): Promise<any> => ({ backend: 'tmux', read: async () => '' })),
  capturePane: vi.fn(async () => ''),
  tmuxSessionNameSnapshot: vi.fn(async () => new Set<string>()),
}))

vi.mock('../terminal-backends/select.js', () => ({ hostTerminalBackendName: vi.fn(async () => 'herdr') }))
vi.mock('../terminal-backends/inventory.js', () => ({ listLiveAgentPanes: mocks.listLiveAgentPanes }))
vi.mock('../terminal-backends/herdr.js', () => ({ readHerdrPaneText: mocks.readHerdrPaneText }))
vi.mock('../terminal-backends/agent-pane-io.js', () => ({ resolveAgentPaneIo: mocks.resolveAgentPaneIo }))
vi.mock('../tmux.js', () => ({ capturePane: mocks.capturePane }))
vi.mock('../tmux-session-snapshot.js', () => ({ tmuxSessionNameSnapshot: mocks.tmuxSessionNameSnapshot }))

import { detectAwaitingInputForAgent } from '../agent-input-detection.js'

const USAGE_LIMIT_SCREEN = readFileSync(
  fileURLToPath(new URL('../__fixtures__/claude-code-usage-limit/weekly-limit-menu.txt', import.meta.url)),
  'utf-8',
)

const NAMED_SESSION_SCREEN = readFileSync(
  fileURLToPath(new URL('../agents/__fixtures__/claude-code-2.1.358/permission-named-session.txt', import.meta.url)),
  'utf-8',
)

const QUESTION_PANE = `
● Bash(git status)
  ⎿  Run git status in the workspace

Do you want to proceed?
❯ 1. Yes
  2. Yes, allow all Bash commands in /tmp/project
  3. No
`

function herdrPane(agentId: string, paneId: string) {
  return { backend: 'herdr' as const, agentId, paneId, terminalId: 't1', state: 'blocked' as const }
}

beforeEach(() => {
  mocks.listLiveAgentPanes.mockReset()
  mocks.listLiveAgentPanes.mockResolvedValue(null)
  mocks.readHerdrPaneText.mockReset()
  mocks.readHerdrPaneText.mockResolvedValue(USAGE_LIMIT_SCREEN)
  mocks.resolveAgentPaneIo.mockReset()
  mocks.resolveAgentPaneIo.mockResolvedValue({ backend: 'tmux', read: async () => '' })
  mocks.capturePane.mockReset()
  mocks.capturePane.mockResolvedValue('')
  mocks.tmuxSessionNameSnapshot.mockReset()
  mocks.tmuxSessionNameSnapshot.mockResolvedValue(new Set<string>())
})

describe('detectAwaitingInputForAgent on a Herdr host (PAN-5685)', () => {
  it('detects the usage-limit menu through readHerdrPaneText, never tmux (ac1)', async () => {
    mocks.listLiveAgentPanes.mockResolvedValue([herdrPane('agent-x', 'w1:p2')])

    const detection = await detectAwaitingInputForAgent('agent-x')

    expect(detection).toMatchObject({ reason: 'usage_limit' })
    expect(mocks.readHerdrPaneText).toHaveBeenCalledWith('w1:p2', 90, 'visible')
    expect(mocks.capturePane).not.toHaveBeenCalled()
    expect(mocks.tmuxSessionNameSnapshot).not.toHaveBeenCalled()
  })

  it('detects a Claude permission menu on the Herdr screen (ac1)', async () => {
    mocks.listLiveAgentPanes.mockResolvedValue([herdrPane('agent-perm', 'w1:p3')])
    mocks.readHerdrPaneText.mockResolvedValue(QUESTION_PANE)

    const detection = await detectAwaitingInputForAgent('agent-perm')

    expect(detection).toMatchObject({ reason: 'tool_permission' })
  })

  it('detects the two-option prompt of a named session on the Herdr screen (PAN-7875)', async () => {
    mocks.listLiveAgentPanes.mockResolvedValue([herdrPane('agent-named', 'w1:p6')])
    mocks.readHerdrPaneText.mockResolvedValue(NAMED_SESSION_SCREEN)

    const detection = await detectAwaitingInputForAgent('agent-named')

    expect(detection).toMatchObject({ reason: 'tool_permission' })
  })

  it('returns null without reading when the agent is not listed', async () => {
    mocks.listLiveAgentPanes.mockResolvedValue([herdrPane('someone-else', 'w1:p1')])

    await expect(detectAwaitingInputForAgent('agent-unlisted')).resolves.toBeNull()
    expect(mocks.readHerdrPaneText).not.toHaveBeenCalled()
  })

  it('does not cache a null inventory: a later call that lists the agent detects (ac2)', async () => {
    mocks.listLiveAgentPanes.mockResolvedValueOnce(null)
    await expect(detectAwaitingInputForAgent('agent-late')).resolves.toBeNull()

    mocks.listLiveAgentPanes.mockResolvedValue([herdrPane('agent-late', 'w1:p4')])
    await expect(detectAwaitingInputForAgent('agent-late')).resolves.toMatchObject({ reason: 'usage_limit' })
  })

  it('does not cache a failed Herdr read: a later successful read detects (ac2)', async () => {
    mocks.listLiveAgentPanes.mockResolvedValue([herdrPane('agent-flaky', 'w1:p5')])
    mocks.readHerdrPaneText.mockRejectedValueOnce(new Error('timeout'))
    await expect(detectAwaitingInputForAgent('agent-flaky')).resolves.toBeNull()

    mocks.readHerdrPaneText.mockResolvedValue(USAGE_LIMIT_SCREEN)
    await expect(detectAwaitingInputForAgent('agent-flaky')).resolves.toMatchObject({ reason: 'usage_limit' })
  })

  it('cache: false reads through resolveAgentPaneIo and never calls listLiveAgentPanes (ac3)', async () => {
    mocks.resolveAgentPaneIo.mockResolvedValue({ backend: 'herdr', read: async () => USAGE_LIMIT_SCREEN })

    const detection = await detectAwaitingInputForAgent('agent-x', { cache: false })

    expect(detection).toMatchObject({ reason: 'usage_limit' })
    expect(mocks.resolveAgentPaneIo).toHaveBeenCalledWith('agent-x')
    expect(mocks.listLiveAgentPanes).not.toHaveBeenCalled()
  })
})
