/**
 * PAN-5681: Claude Code's usage-limit menu, read from a captured pane.
 *
 * The fixture is a real capture of a work agent's pane (2026-11-03), padded
 * with blank rows as a pane read returns it. Claude Code prints the limit as a
 * transcript line ("⎿  You've hit your weekly limit · resets …"), then opens
 * the dialog under a ▔ rule with only "What do you want to do?" and the
 * options. The transcript copy cut the rule's last ▔ in half; it is restored.
 */
import { readFileSync } from 'node:fs'

import { describe, expect, it, vi } from 'vitest'

const io = vi.hoisted(() => ({
  backend: 'herdr' as const,
  read: vi.fn<(lines: number) => Promise<string>>(),
  sendKey: vi.fn(async (_key: string) => undefined),
  pressSendNow: vi.fn(async () => undefined),
}))
const resolveAgentPaneIo = vi.hoisted(() => vi.fn(async () => io))
vi.mock('../terminal-backends/agent-pane-io.js', () => ({ resolveAgentPaneIo }))
const tmuxSessionExists = vi.hoisted(() => vi.fn())
vi.mock('../tmux.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tmux.js')>()),
  sessionExists: tmuxSessionExists,
}))

const { buildChoiceKeystrokes, parsePaneChoiceMenu, usageLimitOfMenu } = await import('../pane-choice-menu.js')
const { answerSessionPaneChoice, captureSessionPaneChoice, paneChoiceFromText } = await import('../session-pane-choice.js')
const { detectAwaitingInputFromPane } = await import('../agent-input-detection.js')
const { appendPaneDetectionKind, isBlockedOnPendingInput } = await import('../agent-enrichment.js')

const FIXTURE = readFileSync(
  new URL('../__fixtures__/claude-code-usage-limit/weekly-limit-menu.txt', import.meta.url),
  'utf8',
)

/** The menu exactly as the issue quotes it: no indent, no blank lines. */
const ISSUE_TEXT = [
  "You've hit your weekly limit · resets Dec 3, 2pm (America/New_York)",
  'What do you want to do?',
  '❯ 1. Stop and wait for limit to reset',
  '  2. Wait here, then continue automatically at Dec 3, 2pm',
  '  3. Switch to usage credits',
  'Enter to confirm · Esc to cancel',
].join('\n')

const RESUME_GATE = [
  'This session is 4h 5m old and 146.9k tokens.',
  '',
  '❯ 1. Resume from summary (recommended)',
  '  2. Resume full session as-is',
  "  3. Don't ask me again",
  '',
  'Enter to confirm · Esc to cancel',
].join('\n')

describe('usage-limit menu detection', () => {
  it('reads the captured pane fixture as a usage-limit pane choice', () => {
    const choice = paneChoiceFromText(FIXTURE)
    expect(choice).toMatchObject({
      confidence: 'high',
      selectedIndex: 0,
      // The ▔ rule bounds the dialog, so scrollback is not its title.
      title: 'What do you want to do?',
      contextLines: ['What do you want to do?'],
      footerHint: 'Enter to confirm · Esc to cancel',
      options: [
        { number: 1, label: 'Stop and wait for limit to reset', recommended: false },
        { number: 2, label: 'Wait here, then continue automatically at Nov 8, 8pm', recommended: false },
        { number: 3, label: 'Switch to usage credits', recommended: false },
      ],
      usageLimit: {
        headline: "You've hit your weekly limit · resets Nov 8, 8pm (America/New_York)",
        resetsAt: 'Nov 8, 8pm (America/New_York)',
      },
    })
  })

  it('still names the menu when the limit line has scrolled out of view', () => {
    const lines = FIXTURE.split('\n')
    const rule = lines.findIndex((line) => line.includes('▔▔▔'))
    const visibleOnly = lines.slice(rule).join('\n')
    expect(paneChoiceFromText(visibleOnly)?.usageLimit).toEqual({
      headline: "You've hit your usage limit",
      resetsAt: 'Nov 8, 8pm',
    })
  })

  it('reads the menu in the form the issue quotes it', () => {
    expect(paneChoiceFromText(ISSUE_TEXT)?.usageLimit?.resetsAt).toBe('Dec 3, 2pm (America/New_York)')
  })

  it('classifies a 5-hour limit and a headline with no reset time', () => {
    const fiveHour = ISSUE_TEXT.replace('weekly limit', '5-hour limit')
    expect(paneChoiceFromText(fiveHour)?.usageLimit?.headline).toMatch(/5-hour limit/)
    const noReset = ISSUE_TEXT.replace(' · resets Dec 3, 2pm (America/New_York)', '')
    // No reset in the headline: the time comes from "continue automatically at …".
    expect(paneChoiceFromText(noReset)?.usageLimit).toEqual({ headline: "You've hit your weekly limit", resetsAt: 'Dec 3, 2pm' })
  })

  it('leaves every other menu unclassified', () => {
    const choice = paneChoiceFromText(RESUME_GATE)
    expect(choice).not.toBeNull()
    expect(choice?.usageLimit).toBeUndefined()
    expect(usageLimitOfMenu(parsePaneChoiceMenu(RESUME_GATE)!)).toBeNull()
  })

  it('does not name another menu that sits below an old limit line', () => {
    const below = `  ⎿  You've hit your weekly limit · resets Nov 8, 8pm (America/New_York)\n\n${RESUME_GATE}`
    expect(paneChoiceFromText(below)?.usageLimit).toBeUndefined()
  })

  it('does not report a menu that output has scrolled past', () => {
    expect(paneChoiceFromText(`${FIXTURE.trimEnd()}\n\n● Waiting for the limit to reset.\n`)).toBeNull()
  })

  it('answers option 2 with one Down and Enter from the cursor row', () => {
    expect(buildChoiceKeystrokes(parsePaneChoiceMenu(FIXTURE)!, 1)).toEqual(['Down', 'Enter'])
  })
})

describe('usage-limit menu on agent panes', () => {
  it('detects the usage_limit reason, a blocking reason, and folds it into the usageLimit kind', () => {
    const detection = detectAwaitingInputFromPane(FIXTURE)
    expect(detection?.reason).toBe('usage_limit')
    expect(detection?.prompt).toContain("You've hit your weekly limit")
    expect(detection?.prompt).toContain('3. Switch to usage credits')
    const kinds: Parameters<typeof appendPaneDetectionKind>[1] = []
    appendPaneDetectionKind(detection, kinds)
    expect(kinds).toEqual(['usageLimit'])
    expect(isBlockedOnPendingInput({ hasPendingQuestion: true, pendingQuestionReason: detection!.reason })).toBe(true)
  })
})

describe('pane-choice through the host terminal backend', () => {
  it('captures through resolveAgentPaneIo by default', async () => {
    io.read.mockResolvedValue(FIXTURE)
    const choice = await captureSessionPaneChoice('conv-flywheel')
    expect(resolveAgentPaneIo).toHaveBeenCalledWith('conv-flywheel')
    expect(choice?.usageLimit).toBeDefined()
  })

  it('answers a Herdr pane with pane keys after checking the signature', async () => {
    io.sendKey.mockClear()
    const signature = paneChoiceFromText(FIXTURE)!.signature
    io.read.mockResolvedValueOnce(FIXTURE).mockResolvedValueOnce('● Waiting until Dec 3, 2pm.\n')
    const result = await answerSessionPaneChoice('conv-flywheel', { selectedIndex: 1, signature }, {
      sleep: async () => undefined,
    })
    expect(result).toEqual({ body: { ok: true, answeredLabel: 'Wait here, then continue automatically at Nov 8, 8pm' } })
    expect(tmuxSessionExists).not.toHaveBeenCalled()
    expect(io.sendKey.mock.calls.map((call) => call[0])).toEqual(['Down', 'Enter'])
  })

  it('refuses without keys when no Herdr pane holds it and no tmux session exists', async () => {
    io.sendKey.mockClear()
    resolveAgentPaneIo.mockResolvedValueOnce({ ...io, backend: 'tmux' as never })
    const { Effect } = await import('effect')
    tmuxSessionExists.mockReturnValueOnce(Effect.succeed(false))
    const signature = paneChoiceFromText(FIXTURE)!.signature
    const result = await answerSessionPaneChoice('conv-flywheel', { selectedIndex: 0, signature }, {
      sleep: async () => undefined,
    })
    expect(result.status).toBe(409)
    expect(io.sendKey).not.toHaveBeenCalled()
  })
})
