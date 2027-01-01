/**
 * PAN-3766 follow-up — answerPiAskModal drives a pi ask modal with keystrokes.
 * All tmux/transcript access is injected; fixtures mirror a captured live pane.
 */
import { Effect } from 'effect'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { answerPiAskModal, type PiAskModalDeps } from '../pi-ask-modal.js'
import type { PendingInputsScan } from '../agent-enrichment.js'

const host = vi.hoisted(() => ({ backend: 'herdr' as 'herdr' | 'tmux' }))
const findHerdrAgentPane = vi.hoisted(() => vi.fn())
const readHerdrPaneText = vi.hoisted(() => vi.fn())
const herdrCall = vi.hoisted(() => vi.fn(async (_method: string, _params: Record<string, unknown>) => ({})))
const capturePane = vi.hoisted(() => vi.fn())
const sendRawKeystroke = vi.hoisted(() => vi.fn())
const tmuxExecAsync = vi.hoisted(() => vi.fn(async (_args: string[]) => ({ stdout: '', stderr: '' })))

// PAN-8345: the real pane IO over a mocked Herdr and tmux, for the tests that inject no pane functions.
vi.mock('../tmux.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tmux.js')>()),
  capturePane,
  sendRawKeystroke,
  tmuxExecAsync,
}))
vi.mock('../terminal-backends/launch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../terminal-backends/launch.js')>()),
  resolveLaunchBackend: async () => ({ name: host.backend }),
}))
vi.mock('../terminal-backends/herdr.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../terminal-backends/herdr.js')>()),
  findHerdrAgentPane,
  readHerdrPaneText,
}))
vi.mock('../terminal-backends/herdr-api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../terminal-backends/herdr-api.js')>()),
  getHerdrApiClient: () => ({ call: herdrCall }),
}))

const TOOL_ID = '5c5bdd4c-1c9d-4a5a-ad52-cf80395bb040|fc_tmp_j1iziob6xvp'

const QUESTION = 'Which battle should I stage so it\'s ready to trigger?'

const OPTIONS = [
  { label: '1 · Camp battle', description: 'Easiest start.' },
  { label: '2 · Strike (offline duel)', description: 'Already half-staged.' },
  { label: '3 · Raid (theft)', description: 'Steal from the stockpile.' },
]

function boxedPane(cursor: number | 'other' = 1): string {
  const mark = (pos: number | 'other', value: number | 'other') => (pos === value ? '❯ ○' : '  ○')
  return `
 ⠙ Choosing which battle to stage live ⟦esc⟧
╭─ Ask ─────────────────────────────╮
│ ${QUESTION} │
├───────────────────────────────────┤
│ ${mark(cursor, 1)} 1 · Camp battle │
│ ${mark(cursor, 2)} 2 · Strike (offline duel) │
│ ${mark(cursor, 3)} 3 · Raid (theft) │
│ ${mark(cursor, 'other')} Other (type your own) │
├───────────────────────────────────┤
│ Enter select · n note · ↑/↓ move · Esc cancel │
╰───────────────────────────────────╯
`
}

function makeScan(overrides: Partial<PendingInputsScan> = {}): PendingInputsScan {
  return {
    askUserQuestions: [
      {
        toolId: TOOL_ID,
        timestamp: '2026-08-22T12:42:54.210Z',
        questions: [{ question: QUESTION, header: 'Battle type', multiSelect: false, options: OPTIONS }],
      },
    ],
    enterPlanModeOpen: false,
    exitPlanModePending: false,
    ...overrides,
  }
}

interface Harness {
  deps: PiAskModalDeps
  keys: string[]
  texts: string[]
  setPaneAfterAnswer: (pane: string) => void
}

function makeHarness(opts: {
  pane?: string
  paneAfterAnswer?: string
  scan?: PendingInputsScan | null
  sessionAlive?: boolean
} = {}): Harness {
  const keys: string[] = []
  const texts: string[] = []
  let pane = opts.pane ?? boxedPane(1)
  let answered = false
  const paneAfter = opts.paneAfterAnswer ?? 'Agent proceeds with the answer.\n'
  return {
    keys,
    texts,
    setPaneAfterAnswer: (p) => { pane = p },
    deps: {
      sessionExists: async () => opts.sessionAlive ?? true,
      resolveTranscript: async () => (opts.scan === null ? null : '/fake/session.jsonl'),
      scanTranscript: async () => opts.scan ?? makeScan(),
      capture: async () => (answered ? paneAfter : pane),
      sendKey: async (_s, key) => {
        keys.push(key)
        if (key === 'Enter') answered = true
      },
      sendText: async (_s, text) => { texts.push(text) },
      sleep: async () => {},
    },
  }
}

describe('answerPiAskModal (PAN-3766)', () => {
  it('moves the cursor from option 1 to option 3 and confirms with Enter', async () => {
    const h = makeHarness()
    const result = await answerPiAskModal('conv-x', { toolUseId: TOOL_ID, answers: ['3 · Raid (theft)'] }, h.deps)

    expect(result.body).toMatchObject({ ok: true, answeredLabel: '3 · Raid (theft)' })
    expect(h.keys).toEqual(['Down', 'Down', 'Enter'])
    expect(h.texts).toEqual([])
  })

  it('moves Up when the cursor sits below the target option', async () => {
    const h = makeHarness({ pane: boxedPane(3) })
    const result = await answerPiAskModal('conv-x', { toolUseId: TOOL_ID, answers: ['1 · Camp battle'] }, h.deps)

    expect(result.body).toMatchObject({ ok: true })
    expect(h.keys).toEqual(['Up', 'Up', 'Enter'])
  })

  it('sends no navigation keys when the cursor is already on the target', async () => {
    const h = makeHarness({ pane: boxedPane(2) })
    const result = await answerPiAskModal('conv-x', { toolUseId: TOOL_ID, answers: ['2 · Strike (offline duel)'] }, h.deps)

    expect(result.body).toMatchObject({ ok: true })
    expect(h.keys).toEqual(['Enter'])
  })

  it('routes a free-text answer through the Other input', async () => {
    const h = makeHarness({ pane: boxedPane(1) })
    const result = await answerPiAskModal('conv-x', { toolUseId: TOOL_ID, answers: ['Stage none, explain more first'] }, h.deps)

    expect(result.body).toMatchObject({ ok: true })
    expect(h.keys).toEqual(['Down', 'Down', 'Down', 'Enter', 'Enter'])
    expect(h.texts).toEqual(['Stage none, explain more first'])
  })

  it('409s when the ask is no longer pending in the transcript', async () => {
    const h = makeHarness({ scan: makeScan({ askUserQuestions: [] }) })
    const result = await answerPiAskModal('conv-x', { toolUseId: TOOL_ID, answers: ['1 · Camp battle'] }, h.deps)

    expect(result.status).toBe(409)
    expect(result.body).toMatchObject({ code: 'ask-gone' })
    expect(h.keys).toEqual([])
  })

  it('409s when the modal is no longer on screen', async () => {
    const h = makeHarness({ pane: 'Agent is working on something else.\n' })
    const result = await answerPiAskModal('conv-x', { toolUseId: TOOL_ID, answers: ['1 · Camp battle'] }, h.deps)

    expect(result.status).toBe(409)
    expect(result.body).toMatchObject({ code: 'modal-gone' })
    expect(h.keys).toEqual([])
  })

  it('409s when the on-screen question differs from the transcript', async () => {
    const pane = boxedPane(1).replace(QUESTION, 'A completely different question?')
    const h = makeHarness({ pane })
    const result = await answerPiAskModal('conv-x', { toolUseId: TOOL_ID, answers: ['1 · Camp battle'] }, h.deps)

    expect(result.status).toBe(409)
    expect(result.body).toMatchObject({ code: 'modal-changed' })
  })

  it('409s when the cursor cannot be parsed', async () => {
    const pane = boxedPane(1).replace('❯ ○ 1 · Camp battle', '  ○ 1 · Camp battle')
    const h = makeHarness({ pane })
    const result = await answerPiAskModal('conv-x', { toolUseId: TOOL_ID, answers: ['1 · Camp battle'] }, h.deps)

    expect(result.status).toBe(409)
    expect(result.body).toMatchObject({ code: 'cursor-unknown' })
  })

  it('409s when the modal is still on screen after the keystrokes', async () => {
    const h = makeHarness({ paneAfterAnswer: boxedPane(1) })
    const result = await answerPiAskModal('conv-x', { toolUseId: TOOL_ID, answers: ['1 · Camp battle'] }, h.deps)

    expect(result.status).toBe(409)
    expect(result.body).toMatchObject({ code: 'delivery-unconfirmed' })
  })

  it('409s a multi-question ask rather than guessing the navigation', async () => {
    const scan = makeScan()
    scan.askUserQuestions[0]!.questions.push({ question: 'Second?', header: 'Q2', multiSelect: false, options: OPTIONS })
    const h = makeHarness({ scan })
    const result = await answerPiAskModal('conv-x', { toolUseId: TOOL_ID, answers: ['1 · Camp battle'] }, h.deps)

    expect(result.status).toBe(409)
    expect(result.body).toMatchObject({ code: 'multi-question-unsupported' })
    expect(h.keys).toEqual([])
  })

  it('409s when the session is not running', async () => {
    const h = makeHarness({ sessionAlive: false })
    const result = await answerPiAskModal('conv-x', { toolUseId: TOOL_ID, answers: ['1 · Camp battle'] }, h.deps)

    expect(result.status).toBe(409)
    expect(h.keys).toEqual([])
  })
})

/** Oh My Pi 17.4.1 draws no numbers on the rows. */
const PLAIN_OPTIONS = [{ label: 'Camp battle' }, { label: 'Strike (offline duel)' }, { label: 'Raid the stockpile of the north fort' }]

function plainPane(rows: string[], cursor: number): string {
  const body = [...rows, 'Other (type your own)'].map((row, n) => `│ ${n === cursor ? '❯' : ' '} ○ ${row}   │`).join('\n')
  return `╭─ Ask ─╮\n│ ${QUESTION} │\n├───────┤\n${body}\n├───────┤\n│ Enter select · n note · ↑/↓ move · Esc cancel │\n╰───────╯\n`
}

function plainScan(options: { label: string }[] = PLAIN_OPTIONS): PendingInputsScan {
  return makeScan({
    askUserQuestions: [{
      toolId: TOOL_ID,
      timestamp: '2026-08-22T12:42:54.210Z',
      questions: [{
        question: QUESTION,
        header: 'Battle type',
        multiSelect: false,
        options: options.map((o) => ({ ...o, description: '' })),
      }],
    }],
  })
}

const PLAIN_ROWS = PLAIN_OPTIONS.map((o) => o.label)

describe('answerPiAskModal rows without numbers (PAN-8345)', () => {
  async function pick(pane: string, answer: string, options = PLAIN_OPTIONS) {
    const h = makeHarness({ pane, scan: plainScan(options) })
    const result = await answerPiAskModal('conv-x', { toolUseId: TOOL_ID, answers: [answer] }, h.deps)
    return { keys: h.keys, result }
  }

  it('finds the cursor by the label of its row', async () => {
    const { keys, result } = await pick(plainPane(PLAIN_ROWS, 1), 'Camp battle')
    expect(result.body).toMatchObject({ ok: true })
    expect(keys).toEqual(['Up', 'Enter'])
  })

  it('finds the cursor on a wrapped row by the start of its label', async () => {
    const rows = ['Camp battle', 'Strike (offline duel)', 'Raid the stockpile of the']
    const { keys } = await pick(plainPane(rows, 2), 'Camp battle')
    expect(keys).toEqual(['Up', 'Up', 'Enter'])
  })

  it('takes the equal label over a longer one that begins with it', async () => {
    const options = [{ label: 'Raid the fort' }, { label: 'Raid' }]
    const { keys } = await pick(plainPane(['Raid the fort', 'Raid'], 1), 'Raid the fort', options)
    expect(keys).toEqual(['Up', 'Enter'])
  })

  it('finds the cursor on the Other row', async () => {
    const { keys } = await pick(plainPane(PLAIN_ROWS, 3), 'Camp battle')
    expect(keys).toEqual(['Up', 'Up', 'Up', 'Enter'])
  })

  it('answers cursor-unknown when two labels fit the row', async () => {
    const options = [{ label: 'Raid the north fort' }, { label: 'Raid the south fort' }]
    const { keys, result } = await pick(plainPane(['Raid the', 'Raid the south fort'], 0), 'Raid the south fort', options)
    expect(result.body).toMatchObject({ code: 'cursor-unknown' })
    expect(keys).toEqual([])
  })
})

describe('answerPiAskModal through the pane IO (PAN-8345)', () => {
  const answered = 'Agent proceeds with the answer.\n'
  let enters = 0
  const screen = async () => (enters >= 2 ? answered : plainPane(PLAIN_ROWS, 0))

  const deps: PiAskModalDeps = {
    sessionExists: async () => true,
    resolveTranscript: async () => '/fake/session.jsonl',
    scanTranscript: async () => plainScan(),
    sleep: async () => {},
  }

  const answerFreeText = () =>
    answerPiAskModal('conv-x', { toolUseId: TOOL_ID, answers: ['Stage none yet'] }, deps)

  beforeEach(() => {
    enters = 0
    host.backend = 'herdr'
    findHerdrAgentPane.mockReset().mockResolvedValue(null)
    readHerdrPaneText.mockReset().mockImplementation(screen)
    capturePane.mockReset().mockImplementation(screen)
    herdrCall.mockReset().mockImplementation(async (_method, params) => {
      if ((params['keys'] as string[] | undefined)?.[0] === 'enter') enters += 1
      return {}
    })
    sendRawKeystroke.mockReset().mockImplementation((_name: string, key: string) => {
      if (key === 'Enter') enters += 1
      return Effect.void
    })
    tmuxExecAsync.mockClear()
  })

  it('keys and pastes into the Herdr pane, and nothing into tmux', async () => {
    findHerdrAgentPane.mockResolvedValue({ paneId: 'p-1', terminalId: 't-1', workspaceId: 'w-1' })

    await expect(answerFreeText()).resolves.toMatchObject({ body: { ok: true } })
    expect(herdrCall.mock.calls.map(([method, params]) => [method, params['keys'] ?? params['text']])).toEqual([
      ['pane.send_keys', ['down']],
      ['pane.send_keys', ['down']],
      ['pane.send_keys', ['down']],
      ['pane.send_keys', ['enter']],
      ['pane.send_text', '\x1b[200~Stage none yet\x1b[201~'],
      ['pane.send_keys', ['enter']],
    ])
    expect(sendRawKeystroke).not.toHaveBeenCalled()
    expect(tmuxExecAsync).not.toHaveBeenCalled()
  })

  it('picks an option with arrows and Enter in the Herdr pane', async () => {
    findHerdrAgentPane.mockResolvedValue({ paneId: 'p-1', terminalId: 't-1', workspaceId: 'w-1' })
    readHerdrPaneText.mockImplementation(async () => (enters >= 1 ? answered : plainPane(PLAIN_ROWS, 0)))

    await expect(
      answerPiAskModal('conv-x', { toolUseId: TOOL_ID, answers: ['Strike (offline duel)'] }, deps),
    ).resolves.toEqual({ body: { ok: true, answeredLabel: 'Strike (offline duel)' } })
    expect(herdrCall.mock.calls.map(([, params]) => params['keys'])).toEqual([['down'], ['enter']])
  })

  it('returns an error, never ok, when the pane cannot be read', async () => {
    findHerdrAgentPane.mockResolvedValue({ paneId: 'p-1', terminalId: 't-1', workspaceId: 'w-1' })
    readHerdrPaneText.mockRejectedValue(new Error('herdr socket closed'))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect(answerFreeText()).resolves.toEqual({ status: 500, body: { error: 'Internal server error' } })
    expect(herdrCall).not.toHaveBeenCalled()
    log.mockRestore()
  })

  it.each(['tmux', 'herdr'] as const)('keys and pastes into tmux on a %s host that holds no Herdr pane', async (backend) => {
    host.backend = backend

    await expect(answerFreeText()).resolves.toMatchObject({ body: { ok: true } })
    expect(sendRawKeystroke.mock.calls.map(([, key, caller]) => [key, caller])).toEqual(
      ['Down', 'Down', 'Down', 'Enter', 'Enter'].map((key) => [key, 'pi-ask-answer']),
    )
    expect(tmuxExecAsync.mock.calls.map(([args]) => args[0])).toEqual(['load-buffer', 'paste-buffer'])
    expect(herdrCall).not.toHaveBeenCalled()
  })

  it('answers modal-gone when no backend has a pane', async () => {
    capturePane.mockResolvedValue('')

    await expect(answerFreeText()).resolves.toMatchObject({ status: 409, body: { code: 'modal-gone' } })
    expect(sendRawKeystroke).not.toHaveBeenCalled()
    expect(herdrCall).not.toHaveBeenCalled()
  })
})
