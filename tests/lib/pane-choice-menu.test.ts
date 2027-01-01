/**
 * PAN-3113 — pane choice-menu parser. Fixtures model the real Claude Code
 * session-resume gate captured from an operator's pane (2026-07-26), plus the
 * false-positive shapes seen in live captures: numbered prose lines, plan
 * outlines, permission menus, and answered menus with output below.
 */
import { readFileSync } from 'node:fs'
import { describe, it, expect } from 'vitest'
import {
  parsePaneChoiceMenu,
  paneChoiceMenuSignature,
  buildChoiceKeystrokes,
  paneHasBlockingChoiceMenu,
  resumeSummaryChoiceIndex,
} from '../../src/lib/pane-choice-menu.js'
import { CLAUDE_RESUME_QUESTION_NEW, CLAUDE_RESUME_QUESTION_OLD } from '../fixtures/claude-resume-question.js'
import { CLAUDE_TRUST_DIALOG_BACKSTOP, CLAUDE_TRUST_DIALOG_PLAIN } from '../fixtures/claude-trust-dialog.js'
import {
  CLAUDE_ACCOUNT_DIALOG,
  CLAUDE_ACCOUNT_DIALOG_CURSOR_ON_COPY,
  CLAUDE_ACCOUNT_DIALOG_BELOW_NUMBERED_LIST,
  CLAUDE_COPY_CONFIRMATION,
} from '../fixtures/claude-account-dialog.js'

/** Verbatim resume-gate menu as rendered in the operator's pane. */
const RESUME_GATE_MENU = [
  'This session is 4h 5m old and 146.9k tokens.',
  '',
  'Resuming the full session will consume a substantial portion of your usage limits. We recommend resuming from a summary.',
  '',
  '❯ 1. Resume from summary (recommended)',
  '  2. Resume full session as-is',
  "  3. Don't ask me again",
  '',
  'Enter to confirm · Esc to cancel',
].join('\n')

describe('parsePaneChoiceMenu — resume gate (real capture)', () => {
  it('parses title, context, options, cursor and footer at high confidence', () => {
    const menu = parsePaneChoiceMenu(RESUME_GATE_MENU)
    expect(menu).not.toBeNull()
    expect(menu!.confidence).toBe('high')
    expect(menu!.title).toBe('This session is 4h 5m old and 146.9k tokens.')
    expect(menu!.contextLines[0]).toBe('This session is 4h 5m old and 146.9k tokens.')
    expect(menu!.options.map((o) => o.label)).toEqual([
      'Resume from summary',
      'Resume full session as-is',
      "Don't ask me again",
    ])
    expect(menu!.options[0]!.recommended).toBe(true)
    expect(menu!.options[1]!.recommended).toBe(false)
    expect(menu!.selectedIndex).toBe(0)
    expect(menu!.footerHint).toBe('Enter to confirm · Esc to cancel')
  })

  it('parses the menu when conversation prose (incl. a numbered prose line) sits above it', () => {
    const pane = [
      '3. FCM push is dead at the credential layer — MIN-906 (High). Google is returning 401 to the backend\'s',
      '   Firebase service account itself, which means no push delivery at all.',
      '',
      'Bottom line: the outage is over and will recur on every deploy until MIN-904 lands.',
      '',
      '✻ Sautéed for 8m 26s',
      '',
      RESUME_GATE_MENU,
    ].join('\n')
    const menu = parsePaneChoiceMenu(pane)
    expect(menu).not.toBeNull()
    expect(menu!.options).toHaveLength(3)
    expect(menu!.title).toBe('This session is 4h 5m old and 146.9k tokens.')
  })

  it('parses when tmux pads the pane with blank filler to full height', () => {
    // A 30-row pane: the menu occupies the top 9 lines, 21 blanks follow.
    const pane = RESUME_GATE_MENU + '\n' + Array.from({ length: 21 }, () => '').join('\n')
    const menu = parsePaneChoiceMenu(pane)
    expect(menu).not.toBeNull()
    expect(menu!.confidence).toBe('high')
    expect(menu!.options).toHaveLength(3)
  })

  it('strips ANSI escapes before parsing', () => {
    const ansi = RESUME_GATE_MENU.replace('❯ 1. Resume', '\x1b[32m❯\x1b[0m 1. Resume')
      .replace('This session is', '\x1b[1mThis session is\x1b[0m')
    const menu = parsePaneChoiceMenu(ansi)
    expect(menu).not.toBeNull()
    expect(menu!.options[0]!.label).toBe('Resume from summary')
  })
})

describe('parsePaneChoiceMenu — cursor variants', () => {
  it('reports selectedIndex from the cursor row', () => {
    const pane = RESUME_GATE_MENU
      .replace('❯ 1. Resume from summary', '  1. Resume from summary')
      .replace('  2. Resume full session as-is', '❯ 2. Resume full session as-is')
    const menu = parsePaneChoiceMenu(pane)
    expect(menu).not.toBeNull()
    expect(menu!.selectedIndex).toBe(1)
  })

  it('drops to low confidence when the footer hint is absent', () => {
    const pane = RESUME_GATE_MENU.replace('\n\nEnter to confirm · Esc to cancel', '')
    const menu = parsePaneChoiceMenu(pane)
    expect(menu).not.toBeNull()
    expect(menu!.confidence).toBe('low')
  })

  it('drops to low confidence when the cursor row is absent (scrolled highlight)', () => {
    const pane = RESUME_GATE_MENU.replace('❯ 1.', '  1.')
    const menu = parsePaneChoiceMenu(pane)
    expect(menu).not.toBeNull()
    expect(menu!.confidence).toBe('low')
    expect(menu!.selectedIndex).toBe(0)
  })

  it('returns null with neither cursor nor footer — a bare numbered list', () => {
    const pane = ['  1. Alpha', '  2. Beta', '  3. Gamma'].join('\n')
    expect(parsePaneChoiceMenu(pane)).toBeNull()
  })
})

describe('parsePaneChoiceMenu — rejections', () => {
  it('rejects Claude permission menus (owned by the tool_permission path)', () => {
    const pane = [
      'Do you want to allow this Bash command?',
      '',
      '❯ 1. Yes',
      "  2. Yes, and don't ask again",
      '  3. No',
      '',
      'Esc to cancel · Tab to amend',
    ].join('\n')
    expect(parsePaneChoiceMenu(pane)).toBeNull()
  })

  it('rejects multi-select menus (space-to-select)', () => {
    const pane = [
      'Pick the items to include:',
      '',
      '❯ 1. First',
      '  2. Second',
      '',
      'Space to select · Enter to confirm',
    ].join('\n')
    expect(parsePaneChoiceMenu(pane)).toBeNull()
  })

  it('rejects a prose numbered list with trailing prose after it', () => {
    const pane = [
      'The plan is:',
      '1. Fix the parser',
      '2. Add tests',
      '3. Ship it',
      'Let me know which step to start with.',
    ].join('\n')
    expect(parsePaneChoiceMenu(pane)).toBeNull()
  })

  it('rejects when real output follows the menu (answered and scrolled)', () => {
    const pane = [
      RESUME_GATE_MENU,
      '',
      'Resuming from summary…',
      '✻ Worked for 12s',
    ].join('\n')
    expect(parsePaneChoiceMenu(pane)).toBeNull()
  })

  it('rejects when a bare input prompt follows the menu', () => {
    const pane = [RESUME_GATE_MENU, '', '❯ '].join('\n')
    expect(parsePaneChoiceMenu(pane)).toBeNull()
  })

  it('rejects non-sequential numbering', () => {
    const pane = [
      '❯ 2. Second thing',
      '  3. Third thing',
      '',
      'Enter to confirm · Esc to cancel',
    ].join('\n')
    expect(parsePaneChoiceMenu(pane)).toBeNull()
  })

  it('rejects a lone option line', () => {
    const pane = ['❯ 1. Only option', '', 'Enter to confirm · Esc to cancel'].join('\n')
    expect(parsePaneChoiceMenu(pane)).toBeNull()
  })

  it('returns null on empty pane text', () => {
    expect(parsePaneChoiceMenu('')).toBeNull()
  })
})

/**
 * PAN-3212 — the blind-Enter guard. The tmux paste fallback used to press Enter
 * whenever it could not verify its paste, which at the resume gate confirmed
 * "Resume from summary" and discarded the operator's full session. The guard
 * must see every menu that blocks the pane, including the two shapes card
 * rendering skips.
 */
describe('paneHasBlockingChoiceMenu', () => {
  it('reports the resume gate', () => {
    expect(paneHasBlockingChoiceMenu(RESUME_GATE_MENU)).toBe(true)
  })

  it('reports permission menus the card path excludes', () => {
    const pane = [
      'Do you want to allow this Bash command?',
      '',
      '❯ 1. Yes',
      "  2. Yes, and don't ask again",
      '  3. No',
      '',
      'Esc to cancel · Tab to amend',
    ].join('\n')
    expect(parsePaneChoiceMenu(pane)).toBeNull()
    expect(paneHasBlockingChoiceMenu(pane)).toBe(true)
  })

  it('reports multi-select menus the card path excludes', () => {
    const pane = [
      'Pick the items to include:',
      '',
      '❯ 1. First',
      '  2. Second',
      '',
      'Space to select · Enter to confirm',
    ].join('\n')
    expect(parsePaneChoiceMenu(pane)).toBeNull()
    expect(paneHasBlockingChoiceMenu(pane)).toBe(true)
  })

  it('stays quiet on an idle composer, so normal delivery still submits', () => {
    const pane = [
      '● All done — the full task list is closed out.',
      '',
      '✻ Baked for 3m 37s',
      '',
      '─────────────────────────────',
      '❯ ',
      '─────────────────────────────',
    ].join('\n')
    expect(paneHasBlockingChoiceMenu(pane)).toBe(false)
  })

  it('stays quiet on a numbered prose list', () => {
    const pane = [
      'The plan is:',
      '1. Fix the parser',
      '2. Add tests',
      '3. Ship it',
      'Let me know which step to start with.',
    ].join('\n')
    expect(paneHasBlockingChoiceMenu(pane)).toBe(false)
  })

  it('stays quiet once the menu has been answered and output follows', () => {
    const pane = [RESUME_GATE_MENU, '', 'Resuming from summary…', '✻ Worked for 12s'].join('\n')
    expect(paneHasBlockingChoiceMenu(pane)).toBe(false)
  })
})

describe('buildChoiceKeystrokes', () => {
  const menu = parsePaneChoiceMenu(RESUME_GATE_MENU)!

  it('confirms in place when the target holds the cursor', () => {
    expect(buildChoiceKeystrokes(menu, 0)).toEqual(['Enter'])
  })

  it('arrows down to a lower option', () => {
    expect(buildChoiceKeystrokes(menu, 1)).toEqual(['Down', 'Enter'])
    expect(buildChoiceKeystrokes(menu, 2)).toEqual(['Down', 'Down', 'Enter'])
  })

  it('arrows up from a lower cursor row', () => {
    const cursorOnThree = parsePaneChoiceMenu(
      RESUME_GATE_MENU
        .replace('❯ 1. Resume from summary', '  1. Resume from summary')
        .replace("  3. Don't ask me again", "❯ 3. Don't ask me again"),
    )!
    expect(buildChoiceKeystrokes(cursorOnThree, 0)).toEqual(['Up', 'Up', 'Enter'])
  })

  it('clamps out-of-range selections', () => {
    expect(buildChoiceKeystrokes(menu, 99)).toEqual(['Down', 'Down', 'Enter'])
  })
})

describe('paneChoiceMenuSignature', () => {
  it('is stable across re-parses of the same menu', () => {
    expect(paneChoiceMenuSignature(parsePaneChoiceMenu(RESUME_GATE_MENU)!))
      .toBe(paneChoiceMenuSignature(parsePaneChoiceMenu(RESUME_GATE_MENU)!))
  })

  it('changes when an option label changes', () => {
    const changed = RESUME_GATE_MENU.replace("Don't ask me again", 'Never ask again')
    expect(paneChoiceMenuSignature(parsePaneChoiceMenu(changed)!))
      .not.toBe(paneChoiceMenuSignature(parsePaneChoiceMenu(RESUME_GATE_MENU)!))
  })
})

describe('parsePaneChoiceMenu — Claude Code folder-trust dialog (PAN-4242)', () => {
  it('parses the plain dialog as two options in rendered order', () => {
    const menu = parsePaneChoiceMenu(CLAUDE_TRUST_DIALOG_PLAIN)
    expect(menu).not.toBeNull()
    expect(menu!.options).toEqual([
      { number: 1, label: 'No, exit', recommended: false },
      { number: 2, label: 'Yes, I trust this folder', recommended: false },
    ])
    expect(menu!.selectedIndex).toBe(0)
    expect(menu!.title).toBe('Accessing workspace:')
    expect(menu!.contextLines).toContain('/dev/shm/pan4242-plain')
    expect(menu!.contextLines).not.toContain('Security guide')
    expect(menu!.footerHint).toBe('Enter to confirm · Esc to cancel')
    expect(menu!.confidence).toBe('high')
  })

  it('parses the backstop dialog with its pre-approved rules as context', () => {
    const menu = parsePaneChoiceMenu(CLAUDE_TRUST_DIALOG_BACKSTOP)
    expect(menu!.options.map((option) => option.label))
      .toEqual(['No, continue without these permissions', 'Yes, I trust this folder'])
    expect(menu!.selectedIndex).toBe(0)
    expect(menu!.title).toBe('Accessing workspace:')
    expect(menu!.contextLines).toContain('Bash(gh issue create:*)')
  })

  it('parses in guard mode and with blank filler below the footer', () => {
    for (const fixture of [CLAUDE_TRUST_DIALOG_PLAIN, CLAUDE_TRUST_DIALOG_BACKSTOP]) {
      expect(parsePaneChoiceMenu(`${fixture}\n\n\n\n`, { mode: 'guard' })).not.toBeNull()
      expect(paneHasBlockingChoiceMenu(fixture)).toBe(true)
    }
  })

  it('answers "Yes, I trust this folder" with Down then Enter', () => {
    for (const fixture of [CLAUDE_TRUST_DIALOG_PLAIN, CLAUDE_TRUST_DIALOG_BACKSTOP]) {
      expect(buildChoiceKeystrokes(parsePaneChoiceMenu(fixture)!, 1)).toEqual(['Down', 'Enter'])
    }
  })

  it('rejects the dialog when real output follows the footer', () => {
    expect(parsePaneChoiceMenu(`${CLAUDE_TRUST_DIALOG_PLAIN}\n● Reading src/index.ts`)).toBeNull()
  })

  it('rejects two unnumbered rows without "Yes, I trust this folder"', () => {
    const lookalike = CLAUDE_TRUST_DIALOG_PLAIN.replace('Yes, I trust this folder', 'Yes, continue')
    expect(parsePaneChoiceMenu(lookalike)).toBeNull()
    expect(paneHasBlockingChoiceMenu(lookalike)).toBe(false)
  })

  it('rejects the rows when no cursor marks one of them', () => {
    expect(parsePaneChoiceMenu(CLAUDE_TRUST_DIALOG_PLAIN.replace('❯ No, exit', '  No, exit'))).toBeNull()
  })

  it('falls through to the trust dialog when a numbered run above it fails the numbered-menu rules (PAN-6224)', () => {
    const dialog = CLAUDE_TRUST_DIALOG_PLAIN.replace(/^\n+/, '')
    const menu = parsePaneChoiceMenu(`  1. First step\n  2. Second step\n${dialog}`)
    expect(menu).not.toBeNull()
    expect(menu!.options.map((option) => option.label))
      .toEqual(['No, exit', 'Yes, I trust this folder'])
  })
})

describe('parsePaneChoiceMenu — Claude Code account dialog (PAN-6224)', () => {
  it('parses the account dialog with title, labels, cursor and footer at high confidence', () => {
    const menu = parsePaneChoiceMenu(CLAUDE_ACCOUNT_DIALOG)
    expect(menu).not.toBeNull()
    expect(menu!.title).toBe('This session belongs to another account')
    expect(menu!.options.map((option) => option.label)).toEqual([
      'Exit Claude Code',
      'Change login',
      'Copy to operator@example.com and continue',
    ])
    expect(menu!.selectedIndex).toBe(0)
    expect(menu!.footerHint).toBe('Enter to confirm · Esc to exit')
    expect(menu!.confidence).toBe('high')
    expect(menu!.contextLines).toContain('Logged in as  operator@example.com')
  })

  it('tracks the cursor onto the Copy row', () => {
    const menu = parsePaneChoiceMenu(CLAUDE_ACCOUNT_DIALOG_CURSOR_ON_COPY)
    expect(menu!.selectedIndex).toBe(2)
  })

  it('still parses below a numbered list (proves the FR-3 fallthrough for this dialog)', () => {
    const menu = parsePaneChoiceMenu(CLAUDE_ACCOUNT_DIALOG_BELOW_NUMBERED_LIST)
    expect(menu!.options.map((option) => option.label)).toEqual([
      'Exit Claude Code',
      'Change login',
      'Copy to operator@example.com and continue',
    ])
  })

  it('parses the copy confirmation', () => {
    const menu = parsePaneChoiceMenu(CLAUDE_COPY_CONFIRMATION)
    expect(menu).not.toBeNull()
    expect(menu!.title).toBe('Copy this session to operator@example.com?')
    expect(menu!.options.map((option) => option.label)).toEqual(['Continue', 'Go Back'])
    expect(menu!.selectedIndex).toBe(1)
  })

  it('is seen by paneHasBlockingChoiceMenu for all four fixtures', () => {
    for (const fixture of [
      CLAUDE_ACCOUNT_DIALOG,
      CLAUDE_ACCOUNT_DIALOG_CURSOR_ON_COPY,
      CLAUDE_ACCOUNT_DIALOG_BELOW_NUMBERED_LIST,
      CLAUDE_COPY_CONFIRMATION,
    ]) {
      expect(paneHasBlockingChoiceMenu(fixture)).toBe(true)
    }
  })

  it('rejects a lookalike title', () => {
    const lookalike = CLAUDE_ACCOUNT_DIALOG.replace(
      'This session belongs to another account',
      'This session belongs to you',
    )
    expect(parsePaneChoiceMenu(lookalike)).toBeNull()
  })

  it('rejects a lookalike first row', () => {
    const lookalike = CLAUDE_ACCOUNT_DIALOG.replace('❯ Exit Claude Code', '❯ Exit')
    expect(parsePaneChoiceMenu(lookalike)).toBeNull()
  })

  it('rejects a copy confirmation lookalike label', () => {
    const lookalike = CLAUDE_COPY_CONFIRMATION.replace('❯ Go Back', '❯ Back')
    expect(parsePaneChoiceMenu(lookalike)).toBeNull()
  })

  it('rejects an account dialog with two cursor rows', () => {
    const lookalike = CLAUDE_ACCOUNT_DIALOG.replace('    Change login', '  ❯ Change login')
    expect(parsePaneChoiceMenu(lookalike)).toBeNull()
  })
})

describe('permission prompts of a named session (PAN-7875)', () => {
  const capture = (name: string): string =>
    readFileSync(new URL(`../../src/lib/agents/__fixtures__/claude-code-2.1.358/${name}`, import.meta.url), 'utf8')

  it('blocks on a permission prompt above a named border', () => {
    for (const name of [
      'permission-named-session.txt',
      'permission-named-session-narrow.txt',
      'permission-named-session-four-options.txt',
    ]) {
      expect(paneHasBlockingChoiceMenu(capture(name)), name).toBe(true)
    }
  })

  it('reads the two options above a named border as a menu', () => {
    const menu = parsePaneChoiceMenu(capture('permission-named-session.txt'))
    expect(menu).not.toBeNull()
    expect(menu!.options.map((o) => o.label)).toEqual(['Yes', 'No'])
    expect(menu!.selectedIndex).toBe(0)
  })
})

describe('resumeSummaryChoiceIndex (PAN-8357)', () => {
  const index = (lines: string[]) => resumeSummaryChoiceIndex(parsePaneChoiceMenu(lines.join('\n'))!)
  const footer = ['', 'Enter to confirm · Esc to cancel']

  it.each([
    ['old', CLAUDE_RESUME_QUESTION_OLD, "Don't ask me again"],
    ['new', CLAUDE_RESUME_QUESTION_NEW, "Don't ask again"],
  ])('knows the question with the %s words and strips the whole bracket', (_words, screen, third) => {
    const menu = parsePaneChoiceMenu(screen)!
    expect(menu.confidence).toBe('high')
    expect(menu.options.map((o) => [o.label, o.recommended])).toEqual([
      ['Resume from summary', true],
      ['Resume full session as-is', false],
      [third, false],
    ])
    expect(resumeSummaryChoiceIndex(menu)).toBe(0)
  })

  it('does not depend on the number or the words of the other options', () => {
    expect(index(['❯ 1. Resume from summary (recommended)', '  2. Resume full session as-is', ...footer])).toBe(0)
  })

  it.each([
    ['no full-session option', ['❯ 1. Resume from summary (recommended)', "  2. Don't ask again", ...footer]],
    ['no recommended summary', ['❯ 1. Resume from summary', '  2. Resume full session as-is (recommended)', ...footer]],
    ['two summary options', ['❯ 1. Resume from summary (recommended)', '  2. Resume from summary of today', '  3. Resume full session as-is', ...footer]],
    ['no cursor', ['  1. Resume from summary (recommended)', '  2. Resume full session as-is', ...footer]],
  ])('gives null for a menu with %s', (_case, lines) => {
    expect(index(lines)).toBeNull()
  })
})
