/**
 * PAN-3113 — parse blocking numbered-choice menus from a captured tmux pane.
 *
 * Claude Code (and sibling harnesses) render modal choices as a cursor-driven
 * numbered menu — the session-resume gate is the driving case. Its old words:
 *
 *   This session is 4h 5m old and 146.9k tokens.
 *
 *   Resuming the full session will consume a substantial portion of your
 *   usage limits. We recommend resuming from a summary.
 *
 *   ❯ 1. Resume from summary (recommended)
 *     2. Resume full session as-is
 *     3. Don't ask me again
 *
 *   Enter to confirm · Esc to cancel
 *
 * and the words of Claude Code 2.1.358 (PAN-8357):
 *
 *   This session is 1d 3h old and 324.4k tokens.
 *
 *   Resuming the full session uses a lot of your usage limits. Resuming from a summary uses less.
 *
 *   ❯ 1. Resume from summary (instant, recommended)
 *     2. Resume full session as-is
 *     3. Don't ask again
 *
 *   enter to confirm · esc to cancel
 *
 * `resumeSummaryChoiceIndex` is the one rule that says a menu is this question.
 *
 * These menus never appear as transcript tool calls, so neither the AUQ
 * pipeline nor the JSONL pending-input scan can see them. This module turns
 * the pane text into a structured menu the dashboard can render as an
 * actionable card (PAN-3113 mockup A) and answer with literal keystrokes
 * (Down × N + Enter).
 *
 * The parser is deliberately conservative — a false positive parks a phantom
 * decision card in a live conversation, which is worse than a miss:
 *
 *  - Options must be numbered sequentially from 1 (kills prose lists such as
 *    "3. FCM push is dead…" and "1. First step / 2. Second step" plans).
 *  - High confidence requires BOTH a ❯ cursor row and a harness footer hint
 *    ("Enter to confirm · Esc to cancel"). Exactly one of the two is low
 *    confidence (render the verbatim mirror, not the card). Neither → null.
 *  - The menu must be the current bottom-of-pane surface: after the menu and
 *    its footer, only blank lines, box separators, or further footer hints
 *    may follow, and as the last line the border with a named session's name
 *    (PAN-7875). Real output below the menu means it was answered/scrolled.
 *  - Claude permission menus ("1. Yes / 2. Yes, and allow / 3. No") are
 *    excluded — the existing tool_permission detection path owns them.
 *  - Multi-select menus ("space to select") are excluded — answering needs
 *    toggle semantics the card does not model.
 *
 * One unnumbered shape is also recognised (PAN-4242): Claude Code's
 * folder-trust dialog, in both its plain ("❯ No, exit") and backstop
 * ("❯ No, continue without these permissions") variants, with "Yes, I trust
 * this folder" as the other row and the harness footer directly below. It is
 * matched by its exact labels only, so the numbered rules above stay as
 * strict as they were; its options are numbered 1 and 2 in rendered order.
 * It is also the fallback whenever the numbered-menu parse finds no menu —
 * including when a numbered-looking run earlier in the pane (e.g. leftover
 * plan prose) fails the numbered rules — so a trust dialog below such a run
 * is still recognised (PAN-6224).
 *
 * Two more unnumbered screens are recognised the same way (PAN-6224): Claude
 * Code's account dialog ("This session belongs to another account" — ❯ Exit
 * Claude Code / Change login / Copy to … and continue), shown on resume when
 * the machine's login differs from the one that started the session, and the
 * copy confirmation that follows ("Copy this session to …?" — Continue /
 * ❯ Go Back). Overdeck never answers either screen automatically.
 */

import { parsePermissionPrompt } from './agents/permission-prompt.js'
import { isNamedSessionBorder, looksLikeHarnessFooterHint } from './pane-footer-hint.js'

export { looksLikeHarnessFooterHint }

const ANSI_PATTERN = /\x1b\[[0-9;?]*[ -/]*[@-~]/g

const CURSOR_CHARS = ['❯', '›']

/** "❯ 1. Resume from summary (recommended)" / "  2. Resume full session as-is" */
const OPTION_LINE = /^\s*(❯|›)?\s*(\d{1,2})[.)]\s+(\S.*)$/

/**
 * Box-drawing separator lines. Claude draws ─── rules around its input box and
 * a ▔▔▔ rule along the top of a dialog (PAN-5681: the usage-limit menu), so
 * either bounds a menu's context.
 */
const SEPARATOR_LINE = /^\s*[─━═▔]{6,}\s*$/

/** Bare input prompt with nothing typed — the menu is gone when this follows. */
const BARE_PROMPT_LINE = /^\s*(❯|›)\s*$/

const MAX_TRAILING_LINES = 6
const MAX_CONTEXT_LINES = 8
const MAX_OPTIONS = 9
const MAX_LABEL_CHARS = 100
/** "(recommended)", or the word after others: "(instant, recommended)". */
const RECOMMENDED_SUFFIX = /\s*\((?:[^()]*,\s*)?recommended\)\s*$/i

export interface PaneChoiceMenuOption {
  /** Number as rendered in the pane (1-based). */
  number: number
  /** Option text with any "(…recommended)" suffix stripped. */
  label: string
  recommended: boolean
}

export type PaneChoiceConfidence = 'high' | 'low'

export interface PaneChoiceMenu {
  /** First context line above the options — the menu's headline. */
  title: string
  /** Non-blank context lines above the options, top-down order. */
  contextLines: string[]
  options: PaneChoiceMenuOption[]
  /** Index into options[] of the row holding the ❯ cursor (0 when unknown). */
  selectedIndex: number
  /** e.g. "Enter to confirm · Esc to cancel", when present. */
  footerHint: string | null
  confidence: PaneChoiceConfidence
}

function cleanLine(line: string): string {
  return line
    .replace(ANSI_PATTERN, '')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/\s+$/g, '')
}

/** "1. Yes / 2. Yes, and allow… / 3. No" — owned by the permission-menu path. */
function looksLikePermissionOptions(options: PaneChoiceMenuOption[]): boolean {
  if (options.length !== 3) return false
  return (
    /^yes$/i.test(options[0]!.label)
    && /^yes,?\s*(?:and\s*)?(?:allow|don't ask|always)/i.test(options[1]!.label)
    && /^no\b/i.test(options[2]!.label)
  )
}

interface ParsedOptionLine {
  cursor: boolean
  number: number
  rawLabel: string
}

function parseOptionLine(line: string): ParsedOptionLine | null {
  const match = OPTION_LINE.exec(line)
  if (!match) return null
  const number = Number(match[2])
  if (!Number.isInteger(number) || number < 1 || number > MAX_OPTIONS) return null
  const rawLabel = match[3]!.trim()
  if (rawLabel.length === 0 || rawLabel.length > MAX_LABEL_CHARS) return null
  return { cursor: Boolean(match[1]), number, rawLabel }
}

/**
 * Parse the last numbered-choice menu in the pane, or null when the pane is
 * not currently blocked on one. See the module header for the conservative
 * acceptance rules.
 *
 * `mode: 'guard'` keeps the menus card rendering excludes — permission prompts
 * and multi-selects. A caller that only wants to know "is this pane blocked on
 * a menu?" must see those too; see `paneHasBlockingChoiceMenu`.
 */
export function parsePaneChoiceMenu(
  paneText: string,
  opts: { mode?: 'card' | 'guard' } = {},
): PaneChoiceMenu | null {
  const mode = opts.mode ?? 'card'
  if (!paneText) return null
  const lines = paneText.split('\n').map(cleanLine)

  // tmux pads the capture with blank filler to the pane's full height — anchor
  // all scanning at the last non-blank line, not the physical end.
  let end = lines.length - 1
  while (end >= 0 && lines[end]!.trim() === '') end -= 1
  if (end < 0) return null

  return parseNumberedMenu(lines, end, mode) ?? parseClaudeTrustDialog(lines, end) ?? parseClaudeAccountDialog(lines, end)
}

/**
 * Parse the last numbered-choice menu in `lines` (see the module header's
 * acceptance rules), or null when none is present or it fails them —
 * including when `lastOption < 0`. The caller falls back to
 * `parseClaudeTrustDialog` on any null, so this never reaches for that
 * fallback itself.
 */
function parseNumberedMenu(
  lines: string[],
  end: number,
  mode: 'card' | 'guard',
): PaneChoiceMenu | null {
  // Find the last line that parses as a numbered option — the candidate
  // menu's final row — then walk upward collecting the contiguous option run.
  let lastOption = -1
  for (let i = end; i >= 0; i -= 1) {
    if (parseOptionLine(lines[i]!)) { lastOption = i; break }
    // Don't scan the whole scrollback: menus are current-surface UI, so only
    // look back through what trailing chrome we would accept anyway.
    if (end - i > MAX_TRAILING_LINES + MAX_OPTIONS) break
  }
  if (lastOption < 0) return null

  const optionLines: ParsedOptionLine[] = []
  let firstOption = lastOption
  for (let i = lastOption; i >= 0; i -= 1) {
    const parsed = parseOptionLine(lines[i]!)
    if (!parsed) break
    optionLines.unshift(parsed)
    firstOption = i
  }
  if (optionLines.length < 2 || optionLines.length > MAX_OPTIONS) return null

  // Numbers must be sequential from 1 — a prose list ("3. FCM push is dead…")
  // or a plan outline never satisfies this.
  for (let i = 0; i < optionLines.length; i += 1) {
    if (optionLines[i]!.number !== i + 1) return null
  }

  const cursorRows = optionLines
    .map((opt, index) => (opt.cursor ? index : -1))
    .filter((index) => index >= 0)
  if (cursorRows.length > 1) return null

  // Trailing rule: after the option block, only blank lines, box separators,
  // or harness footer hints may follow (bounded), and last the border with a
  // named session's name (PAN-7875). A bare ❯ prompt or real output below means
  // the menu was answered or scrolled away.
  const trailing = lines.slice(lastOption + 1).filter((line) => line.trim() !== '')
  if (isNamedSessionBorder(trailing.at(-1) ?? '')) trailing.pop()
  if (trailing.length > MAX_TRAILING_LINES) return null
  let footerHint: string | null = null
  for (const line of trailing) {
    if (BARE_PROMPT_LINE.test(line)) return null
    if (SEPARATOR_LINE.test(line)) continue
    if (looksLikeHarnessFooterHint(line.trim())) {
      if (footerHint === null) footerHint = line.trim()
      continue
    }
    return null
  }

  const options: PaneChoiceMenuOption[] = optionLines.map((opt) => {
    const recommended = RECOMMENDED_SUFFIX.test(opt.rawLabel)
    return {
      number: opt.number,
      label: recommended ? opt.rawLabel.replace(RECOMMENDED_SUFFIX, '') : opt.rawLabel,
      recommended,
    }
  })

  // Exclusions — menus another pipeline owns, or shapes the card cannot model.
  // Guard mode keeps them: they still block the pane, so a caller about to
  // press Enter blind must be told they are there.
  if (mode === 'card') {
    if (looksLikePermissionOptions(options)) return null
    if (footerHint && /space\s+to\s+(?:select|toggle)/i.test(footerHint)) return null
  }

  // Context block: lines above the first option, skipping the blank gap, then
  // collecting upward. Menus keep their context tight (headline + one
  // explanation paragraph), so cap at two blank-separated paragraphs — a third
  // paragraph upward is scrollback from the previous turn, not menu context.
  // `paragraphs` counts completed paragraphs (incremented on each paragraph's
  // top line, i.e. the non-blank line whose downward neighbour is blank).
  const contextLines: string[] = []
  let paragraphs = 0
  let i = firstOption - 1
  while (i >= 0 && lines[i]!.trim() === '') i -= 1
  for (; i >= 0 && contextLines.length < MAX_CONTEXT_LINES; i -= 1) {
    const line = lines[i]!
    if (SEPARATOR_LINE.test(line) || BARE_PROMPT_LINE.test(line)) break
    if (parseOptionLine(line)) break
    if (line.trim() === '') {
      // Blank run: crossing into a third paragraph means we have left the
      // menu's own context — stop before it.
      if (paragraphs >= 2) break
      let j = i - 1
      while (j >= 0 && lines[j]!.trim() === '') j -= 1
      if (j < 0 || SEPARATOR_LINE.test(lines[j]!) || BARE_PROMPT_LINE.test(lines[j]!) || parseOptionLine(lines[j])) break
      i = j + 1
      continue
    }
    if (lines[i + 1] === undefined || lines[i + 1]!.trim() === '') paragraphs += 1
    contextLines.unshift(line.trim())
  }

  const hasCursor = cursorRows.length === 1
  if (!hasCursor && footerHint === null) return null
  const confidence: PaneChoiceConfidence = hasCursor && footerHint !== null ? 'high' : 'low'

  return {
    title: contextLines[0] ?? options[0]!.label,
    contextLines,
    options,
    selectedIndex: hasCursor ? cursorRows[0]! : 0,
    footerHint,
    confidence,
  }
}

const TRUST_CONFIRM_LABEL = 'Yes, I trust this folder'
const TRUST_DIALOG_TITLE = 'Accessing workspace:'
/** "❯ No, exit" / "  Yes, I trust this folder" — the trust dialog's unnumbered rows. */
const UNNUMBERED_OPTION_LINE = /^\s*(❯|›)?\s*(\S.*)$/
const MAX_TRUST_CONTEXT_LINES = 12
/** How far above the options the context walk may look for the dialog's top. */
const MAX_TRUST_CONTEXT_SCAN = 40

/**
 * PAN-4242: Claude Code's folder-trust dialog, whose two options carry no
 * numbers. Exact shape only: the harness footer is the last line, the two
 * option rows sit directly above it (one with the cursor), and one option is
 * literally "Yes, I trust this folder" while the other starts "No, ". The
 * options are numbered 1 and 2 in rendered order.
 */
function parseClaudeTrustDialog(lines: string[], end: number): PaneChoiceMenu | null {
  const footer = lines[end]!.trim()
  if (!looksLikeHarnessFooterHint(footer)) return null

  let bottom = end - 1
  while (bottom >= 0 && lines[bottom]!.trim() === '') bottom -= 1
  let top = bottom
  while (top - 1 >= 0 && lines[top - 1]!.trim() !== '' && !SEPARATOR_LINE.test(lines[top - 1]!)) top -= 1
  if (bottom < 0 || bottom - top + 1 !== 2) return null

  const rows = [lines[top]!, lines[bottom]!].map((line) => UNNUMBERED_OPTION_LINE.exec(line))
  if (rows.some((row) => row === null)) return null
  const parsed = rows.map((row) => ({ cursor: Boolean(row![1]), label: row![2]!.trim() }))
  const cursorRows = parsed.map((row, index) => (row.cursor ? index : -1)).filter((index) => index >= 0)
  if (cursorRows.length !== 1) return null
  const labels = parsed.map((row) => row.label)
  const confirm = labels.indexOf(TRUST_CONFIRM_LABEL)
  if (confirm < 0 || !labels[1 - confirm]!.startsWith('No, ')) return null

  // Context: up to the dialog's top rule (or its title line), top-down.
  const contextLines: string[] = []
  for (let i = top - 1; i >= 0 && top - i <= MAX_TRUST_CONTEXT_SCAN; i -= 1) {
    const line = lines[i]!.trim()
    if (SEPARATOR_LINE.test(line)) break
    if (line === '' || line === 'Security guide') continue
    contextLines.unshift(line)
    if (line === TRUST_DIALOG_TITLE) break
  }
  const kept = contextLines.slice(0, MAX_TRUST_CONTEXT_LINES)

  return {
    title: kept[0] ?? TRUST_DIALOG_TITLE,
    contextLines: kept,
    options: labels.map((label, index) => ({ number: index + 1, label, recommended: false })),
    selectedIndex: cursorRows[0]!,
    footerHint: footer,
    confidence: 'high',
  }
}

const ACCOUNT_DIALOG_TITLE_PREFIX = 'This session belongs to another '
const ACCOUNT_DIALOG_FIRST_ROW = 'Exit Claude Code'
const COPY_CONFIRM_TITLE = /^(?:Copy this session to|Continue this session as) .+\?$/
const COPY_CONFIRM_LABELS = ['Continue', 'Go Back']
const MAX_ACCOUNT_DIALOG_ROWS = 4

/**
 * PAN-6224: Claude Code's account dialog ("This session belongs to another
 * account" — ❯ Exit Claude Code / Change login / Copy to … and continue) and
 * the copy confirmation that follows ("Copy this session to …?" — Continue /
 * ❯ Go Back). Rows carry no numbers; the footer is the last line, blank lines
 * may sit between it and the rows, and a ▔ rule tops the dialog. Matched by
 * exact anchors only. Overdeck never answers either screen by itself: Change
 * login changes the machine's login under every session, and Copy shares the
 * history with another account.
 */
function parseClaudeAccountDialog(lines: string[], end: number): PaneChoiceMenu | null {
  const footer = lines[end]!.trim()
  if (!looksLikeHarnessFooterHint(footer)) return null

  let bottom = end - 1
  while (bottom >= 0 && lines[bottom]!.trim() === '') bottom -= 1
  let top = bottom
  while (top - 1 >= 0 && lines[top - 1]!.trim() !== '' && !SEPARATOR_LINE.test(lines[top - 1]!)) top -= 1
  if (bottom < 0 || bottom - top + 1 > MAX_ACCOUNT_DIALOG_ROWS) return null

  const rows = lines.slice(top, bottom + 1).map((line) => UNNUMBERED_OPTION_LINE.exec(line))
  if (rows.some((row) => row === null)) return null
  const parsed = rows.map((row) => ({ cursor: Boolean(row![1]), label: row![2]!.trim() }))
  const cursorRows = parsed.map((row, index) => (row.cursor ? index : -1)).filter((index) => index >= 0)
  if (cursorRows.length !== 1) return null
  const labels = parsed.map((row) => row.label)

  // Context: up to the dialog's top rule, skipping blank rows, top-down.
  const contextLines: string[] = []
  for (let i = top - 1; i >= 0 && top - i <= MAX_TRUST_CONTEXT_SCAN; i -= 1) {
    const line = lines[i]!.trim()
    if (SEPARATOR_LINE.test(line)) break
    if (line === '') continue
    contextLines.unshift(line)
  }

  const isAccountDialog = contextLines[0]?.startsWith(ACCOUNT_DIALOG_TITLE_PREFIX) && labels[0] === ACCOUNT_DIALOG_FIRST_ROW
  const isCopyConfirmation = COPY_CONFIRM_TITLE.test(contextLines[0] ?? '')
    && labels.length === 2
    && COPY_CONFIRM_LABELS.every((label) => labels.includes(label))
  if (!isAccountDialog && !isCopyConfirmation) return null

  return {
    title: contextLines[0]!,
    contextLines: contextLines.slice(0, MAX_TRUST_CONTEXT_LINES),
    options: labels.map((label, index) => ({ number: index + 1, label, recommended: false })),
    selectedIndex: cursorRows[0]!,
    footerHint: footer,
    confidence: 'high',
  }
}

/**
 * True when the pane is blocked on ANY numbered menu, including the permission
 * and multi-select shapes card rendering skips.
 *
 * Callers that would otherwise press Enter with nothing verified in the
 * composer MUST consult this first: a bare Enter confirms the menu's
 * highlighted row, which answers a question nobody asked. The session-resume
 * gate defaults to "Resume from summary", so a stray Enter there discards the
 * operator's full session (PAN-3212).
 *
 * PAN-7057: a permission prompt whose "always allow" row is long or wrapped is
 * not a numbered menu to `parsePaneChoiceMenu`, and its highlighted row is
 * "Yes", so the permission parser is asked too.
 */
export function paneHasBlockingChoiceMenu(paneText: string): boolean {
  return parsePaneChoiceMenu(paneText, { mode: 'guard' }) !== null || parsePermissionPrompt(paneText) !== null
}

/** PAN-5681: what a Claude Code usage-limit menu says. */
export interface PaneChoiceUsageLimit {
  /** The limit line, e.g. "You've hit your weekly limit · resets Dec 3, 2pm (America/New_York)". */
  headline: string
  /** The reset time as the pane shows it ("Dec 3, 2pm (America/New_York)"), or null when absent. */
  resetsAt: string | null
}

/** "You've hit your weekly limit", "You've hit your 5-hour limit", "You have hit your usage limit". */
const USAGE_LIMIT_HEADLINE = /\bhit your\b.{0,40}\blimit\b/i
const USAGE_LIMIT_RESETS = /\bresets\s+(?:at\s+)?(.+?)\s*$/i
/** "Stop and wait for limit to reset", "Switch to usage credits", "…continue automatically…" (also `/rate-limit-options`). */
const USAGE_LIMIT_OPTION = /\blimit to reset\b|\busage credits\b|\bcontinue automatically\b/i
/** "Wait here, then continue automatically at Dec 3, 2pm". */
const CONTINUE_AT_OPTION = /\bcontinue automatically at\s+(.+?)\s*$/i
/** The transcript's "⎿  You've hit…" line sits a few rows above the dialog's ▔ rule. */
const HEADLINE_SCAN_LINES = 12
const LEADING_GLYPHS = /^[\s\u00a0⎿│]+/
const FALLBACK_HEADLINE = "You've hit your usage limit"

/**
 * PAN-5681: names Claude Code's usage-limit menu, or null for every other menu.
 *
 * Claude Code prints the limit as a transcript line ("⎿  You've hit your
 * weekly limit · resets …") and then opens a dialog under a ▔ rule that holds
 * only "What do you want to do?" and the options. So the menu is recognized by
 * its own options ("…limit to reset", "…usage credits"): a limit line in the
 * context alone could be scrollback above some other menu. The headline and
 * reset time come from the dialog or the few pane lines above the options when
 * `paneText` holds them; when the headline has scrolled out of view, the reset
 * time comes from "continue automatically at …".
 */
export function usageLimitOfMenu(
  menu: Pick<PaneChoiceMenu, 'contextLines' | 'title' | 'options'>,
  paneText = '',
): PaneChoiceUsageLimit | null {
  if (!menu.options.some((option) => USAGE_LIMIT_OPTION.test(option.label))) return null
  const inDialog = [menu.title, ...menu.contextLines].find((line) => USAGE_LIMIT_HEADLINE.test(line))

  const headline = (inDialog ?? headlineAboveMenu(paneText, menu))?.replace(LEADING_GLYPHS, '').trim()
  const resets = headline ? USAGE_LIMIT_RESETS.exec(headline)?.[1] : undefined
  const continueAt = menu.options.map((option) => CONTINUE_AT_OPTION.exec(option.label)?.[1]).find(Boolean)
  return { headline: headline || FALLBACK_HEADLINE, resetsAt: (resets ?? continueAt)?.trim() || null }
}

/** The nearest "hit your … limit" line within a few rows above the menu's first option. */
function headlineAboveMenu(paneText: string, menu: Pick<PaneChoiceMenu, 'options'>): string | undefined {
  const first = menu.options[0]
  if (!paneText || !first) return undefined
  const lines = paneText.split('\n').map(cleanLine)
  let optionRow = -1
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const parsed = parseOptionLine(lines[i]!)
    if (parsed && parsed.number === 1 && parsed.rawLabel.startsWith(first.label)) { optionRow = i; break }
  }
  for (let i = optionRow - 1; i >= 0 && optionRow - i <= HEADLINE_SCAN_LINES; i -= 1) {
    if (USAGE_LIMIT_HEADLINE.test(lines[i]!)) return lines[i]
  }
  return undefined
}

const RESUME_SUMMARY_OPTION = /^Resume from summary\b/i
const RESUME_FULL_SESSION_OPTION = /^Resume full session\b/i

/**
 * PAN-8357: the index of the summary option when the menu is Claude Code's
 * question how to resume an old, large session, or null for every other menu.
 *
 * The question is known by its meaning: a high-confidence menu with exactly one
 * recommended "Resume from summary" option and exactly one "Resume full
 * session" option. The number of options and all other labels may change.
 */
export function resumeSummaryChoiceIndex(menu: Pick<PaneChoiceMenu, 'options' | 'confidence'>): number | null {
  if (menu.confidence !== 'high') return null
  const summaries = menu.options.flatMap((option, index) => (RESUME_SUMMARY_OPTION.test(option.label) ? [index] : []))
  const fullSessions = menu.options.filter((option) => RESUME_FULL_SESSION_OPTION.test(option.label))
  if (summaries.length !== 1 || fullSessions.length !== 1) return null
  const index = summaries[0]!
  return menu.options[index]!.recommended ? index : null
}

/** Stable identity for patrol dedupe — same menu re-parsed must not re-surface. */
export function paneChoiceMenuSignature(menu: PaneChoiceMenu): string {
  return `${menu.title}::${menu.options.map((o) => `${o.number}:${o.label}`).join('|')}`
}

/**
 * Literal tmux keystrokes answering the menu with `selectedIndex`: arrow the
 * cursor from its current row to the target, then confirm. Claude Code menus
 * move the ❯ cursor with ↑/↓ and confirm with Enter; number keys are not
 * guaranteed across harness versions, so arrows are the universal path.
 */
export function buildChoiceKeystrokes(menu: PaneChoiceMenu, selectedIndex: number): string[] {
  const clamped = Math.max(0, Math.min(selectedIndex, menu.options.length - 1))
  const from = menu.selectedIndex
  const keys: string[] = []
  for (let i = from; i < clamped; i += 1) keys.push('Down')
  for (let i = from; i > clamped; i -= 1) keys.push('Up')
  keys.push('Enter')
  return keys
}
