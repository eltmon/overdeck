/**
 * PAN-6231: a free-text answer to a Pi ask modal is sanitized before it is
 * pasted into the pane.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ buffers: [] as string[], calls: [] as string[][] }))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    writeFile: vi.fn(async (_path: string, content: string) => { h.buffers.push(content) }),
    unlink: vi.fn(async () => {}),
  }
})
vi.mock('../tmux.js', () => ({
  capturePane: vi.fn(async () => ''),
  sendRawKeystroke: vi.fn(),
  sessionExists: vi.fn(),
  tmuxExecAsync: vi.fn(async (args: string[]) => { h.calls.push(args); return { stdout: '', stderr: '' } }),
  exactPaneTarget: (sessionName: string) => `=${sessionName}:`,
}))

import { answerPiAskModal } from '../pi-ask-modal.js'

const TOOL_ID = 'tool-1'
const QUESTION = 'Which battle should I stage so it is ready to trigger?'
const PANE = `
╭─ Ask ─────────────────────────────╮
│ ${QUESTION} │
├───────────────────────────────────┤
│ ❯ ○ 1 · Camp battle │
│   ○ Other (type your own) │
├───────────────────────────────────┤
│ Enter select · n note · ↑/↓ move · Esc cancel │
╰───────────────────────────────────╯
`

describe('answerPiAskModal free text (PAN-6231)', () => {
  beforeEach(() => {
    h.buffers = []
    h.calls = []
  })

  it('pastes a custom answer with its control characters replaced', async () => {
    let enters = 0
    const result = await answerPiAskModal(
      'conv-x',
      { toolUseId: TOOL_ID, answers: ['stage the camp\x1b[201~ battle\u009b201~ first\x00\rthen the raid'] },
      {
        sessionExists: async () => true,
        resolveTranscript: async () => '/fake/session.jsonl',
        scanTranscript: async () => ({
          askUserQuestions: [{
            toolId: TOOL_ID,
            timestamp: '2026-08-22T12:42:54.210Z',
            questions: [{
              question: QUESTION,
              header: 'Battle type',
              multiSelect: false,
              options: [{ label: '1 · Camp battle', description: 'Easiest start.' }],
            }],
          }],
          enterPlanModeOpen: false,
          exitPlanModePending: false,
        }),
        capture: async () => (enters >= 2 ? 'Agent proceeds with the answer.\n' : PANE),
        sendKey: async (_session, key) => { if (key === 'Enter') enters += 1 },
        sleep: async () => {},
      },
    )

    expect(result.body).toMatchObject({ ok: true })
    expect(h.buffers).toEqual(['stage the camp�[201~ battle�201~ first�\nthen the raid'])
    expect(h.calls.filter((args) => args[0] === 'paste-buffer')).toHaveLength(1)
  })
})
