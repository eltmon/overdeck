/**
 * PAN-6231, PAN-8345: a free-text answer to a Pi ask modal goes to the pane IO's
 * `pasteText`, which sanitizes it (agent-pane-io-keys.test.ts).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ pasted: [] as string[], enters: 0 }))

vi.mock('../terminal-backends/agent-pane-io.js', () => ({
  resolveAgentPaneIo: vi.fn(async () => ({
    backend: 'herdr',
    read: async () => (h.enters >= 2 ? 'Agent proceeds with the answer.\n' : PANE),
    sendKey: async (key: string) => { if (key === 'Enter') h.enters += 1 },
    pasteText: async (text: string) => { h.pasted.push(text) },
    pressSendNow: async () => {},
  })),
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
    h.pasted = []
    h.enters = 0
  })

  it('hands a custom answer to pasteText', async () => {
    const result = await answerPiAskModal(
      'conv-x',
      { toolUseId: TOOL_ID, answers: ['stage the camp first, then the raid'] },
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
        sleep: async () => {},
      },
    )

    expect(result.body).toMatchObject({ ok: true })
    expect(h.pasted).toEqual(['stage the camp first, then the raid'])
  })
})
