/**
 * PAN-4278: parse Claude Code's tool-permission prompt from a plain-text pane.
 *
 * Claude Code 2.1.280 replaces its input box with this block while a tool
 * call waits for permission (captured in `__fixtures__/claude-code-2.1.280/`):
 *
 *     ────────────────────────────────────────
 *      Bash command · from the general-purpose agent
 *
 *        Q=$(pwd)/queue; rm -f "$Q"/*
 *        Execute queue cleanup command
 *
 *      │ Dangerous rm operation on possibly-empty variable path: …
 *
 *      Do you want to proceed?
 *      ❯ 1. Yes
 *        2. No
 *
 *      Esc to cancel · Tab to amend
 *
 * A background subagent's prompt draws in the main view too; its title
 * carries ` · from the <type> agent`. The menu has 2 options (Yes / No) or 3
 * (Yes / Yes, and always allow … / No).
 *
 * PAN-7875: a named session (`--name`, which every issue agent has) also draws
 * a border with that name below the key hints (`__fixtures__/claude-code-2.1.358/`):
 *
 *     ──────────────────────────── agent-slk-1 ─
 *
 * The rule characters before the name shrink with the pane, down to none, so
 * it is matched by its shape (`isNamedSessionBorder`) and only as the last
 * non-blank line: an answered prompt has output or the composer below it.
 *
 * The option block is parsed here rather than through `parsePaneChoiceMenu`:
 * that parser rejects labels over 100 characters and wrapped option rows, and
 * the "always allow" label names a path, which often exceeds both. The
 * acceptance rules stay as conservative — the prompt must be the bottom-most
 * surface of the pane, carry exactly one `❯` cursor row, and sit under a `───`
 * rule — because a false positive would offer to press keys into a pane that
 * is not asking anything.
 *
 * PAN-4466: a prompt taller than the pane's visible screen loses its `───`
 * rule and title line off the top (`__fixtures__/claude-code-2.1.284/`, which
 * prefixes every wrapped command line with `│`, the same bar the reason uses).
 * Such a prompt is accepted as **clipped** only under the stricter D2 rules:
 * the question must match `QUESTION_LINE` (not just `PERMISSION_TEXT`), a
 * trailing `Esc to cancel` hint must be on screen, and no rule may appear in
 * the scan window above the question. A clipped prompt has `header: null` and
 * `fromAgent: null` — the asking thread is unknown — and its whole visible
 * window becomes `detail`/`reason` lines.
 *
 * PAN-6195: the block-start search looks for the real top rule, which spans
 * the pane from column 0 — never for a command or heredoc-body row that
 * happens to be made only of box-drawing characters, which is always
 * left-indented like every other row Claude Code draws inside the box.
 * Treating that indented row as the rule would drop every row above it,
 * including the first lines of the command, while still reporting the
 * prompt as unclipped (`__fixtures__/claude-code-2.1.336/permission-cant-rule-out.txt`
 * with an inserted separator-only command row, in the test file).
 */

import { isNamedSessionBorder, looksLikeHarnessFooterHint } from '../pane-footer-hint.js';
import type { SelectorKey } from '../terminal-backends/selector-key.js';

export type PermissionChoice = 'allow-once' | 'allow-always' | 'deny';

export interface PermissionPromptOption {
  readonly index: number;        // position in options[]
  readonly number: number;       // number as rendered in the pane
  readonly label: string;
  readonly choice: PermissionChoice;
}

export interface PermissionPrompt {
  readonly signature: string;          // title line + detail + reason + options; stable for one on-screen prompt
  readonly header: string | null;      // e.g. 'Bash command'; null when clipped
  readonly fromAgent: string | null;   // 'general-purpose' for ' · from the general-purpose agent', else null
  // true when the rule and title scrolled off the top of the screen; header
  // and fromAgent are then null and the asking thread is unknown.
  readonly clipped: boolean;
  readonly detailLines: readonly string[];
  readonly reason: string | null;
  // PAN-7876: every row of the block below the title, those read as `reason` included, with
  // their bars: a command line read as the warning is missing from `detailLines`.
  readonly blockLines: readonly string[];
  readonly options: readonly PermissionPromptOption[];
  readonly selectedIndex: number;      // index of the ❯ row
}

export type PermissionKey = Exclude<SelectorKey, 'Escape'>;

const ANSI_PATTERN = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const OPTION_LINE = /^\s*([❯›])?\s*(\d)[.)]\s+(\S.*)$/;
const SEPARATOR_LINE = /^\s*[─━═]{6,}\s*$/;
// PAN-6195 review fix: Claude Code's real top rule spans the pane from column 0; every row
// Claude Code draws inside the box (the title, a command, a heredoc body) is left-indented. A
// command or heredoc body line made only of box-drawing characters (6+ in a row) must not be
// mistaken for that rule, or everything above it — the real title and the start of the command —
// is silently dropped and the prompt is reported as unclipped. Unlike SEPARATOR_LINE, this pattern
// never matches an indented row.
const TOP_RULE_LINE = /^[─━═]{6,}\s*$/;
const BARE_PROMPT_LINE = /^\s*[❯›]\s*$/;
const REASON_BAR = /^│\s*/;
// PAN-6014: Claude Code 2.1.336's unparsed-command safety check reads "Claude Code can't be sure it
// read this command the way the shell will, so it can't rule out a dangerous removal. …".
const REASON_TEXT = /^(?:Dangerous|Warning|This command|Claude Code can't|.*cannot be auto-allowed|.*can't rule out)/i;
const QUESTION_LINE = /^do you want to\b/i;
const CANCEL_HINT = /\besc to cancel\b/i;
const PERMISSION_TEXT = /permission|allow(?:\s+this)?|tool use|bash command|mcp tool|do you want to proceed|do you want to continue/i;
const ALLOW_ALWAYS_LABEL = /^yes,?\s*(?:and\s*)?(?:allow|don't ask|always)/i;
const FROM_AGENT_SUFFIX = /^(.*?)\s+·\s+from\s+(?:the\s+)?(.+?)(?:\s+agent)?$/i;

const MAX_TRAILING_LINES = 6;
const MAX_OPTION_SCAN = 24;
const MAX_BLOCK_LINES = 40;

function cleanLine(line: string): string {
  return line
    .replace(ANSI_PATTERN, '')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/\s+$/g, '');
}

interface RawOption {
  cursor: boolean;
  number: number;
  label: string;
}

/**
 * Parse the permission prompt at the bottom of `paneText`, or null when the
 * pane is not currently blocked on one (including PAN-3113 choice menus and the
 * agent selector).
 */
export function parsePermissionPrompt(paneText: string): PermissionPrompt | null {
  if (!paneText) return null;
  const lines = paneText.split('\n').map(cleanLine);

  let end = lines.length - 1;
  while (end >= 0 && lines[end]!.trim() === '') end -= 1;
  if (end < 0) return null;

  // Option 1 ("Yes") is the anchor: the last one near the bottom of the pane.
  let first = -1;
  for (let i = end; i >= 0 && end - i <= MAX_OPTION_SCAN; i -= 1) {
    const match = OPTION_LINE.exec(lines[i]!);
    if (match && match[2] === '1' && /^yes\b/i.test(match[3]!.trim())) { first = i; break; }
  }
  if (first < 0) return null;

  // Options run downward from option 1; an indented non-numbered line directly
  // below an option continues its wrapped label. A blank line ends the block.
  const raw: RawOption[] = [];
  let i = first;
  for (; i <= end; i += 1) {
    const line = lines[i]!;
    if (line.trim() === '') break;
    const match = OPTION_LINE.exec(line);
    if (match && Number(match[2]) === raw.length + 1) {
      raw.push({ cursor: Boolean(match[1]), number: Number(match[2]), label: match[3]!.trim() });
      continue;
    }
    if (raw.length > 0 && /^\s/.test(line) && !SEPARATOR_LINE.test(line) && !BARE_PROMPT_LINE.test(line)) {
      raw[raw.length - 1]!.label += ` ${line.trim()}`;
      continue;
    }
    return null;
  }

  // Nothing but blank lines, rules, key hints and a last named border may sit
  // below the menu: real output there means the prompt was answered or scrolled away.
  const trailing = lines.slice(i, end + 1).filter((line) => line.trim() !== '');
  // PAN-7875: dropped first, so a name such as 'esc to cancel' is never read as a key hint.
  if (isNamedSessionBorder(trailing.at(-1) ?? '')) trailing.pop();
  if (trailing.length > MAX_TRAILING_LINES) return null;
  for (const line of trailing) {
    if (SEPARATOR_LINE.test(line)) continue;
    if (looksLikeHarnessFooterHint(line.trim())) continue;
    return null;
  }

  if (raw.length < 2 || raw.length > 3) return null;
  if (!/^no\b/i.test(raw[raw.length - 1]!.label)) return null;
  if (raw.length === 3 && !ALLOW_ALWAYS_LABEL.test(raw[1]!.label)) return null;
  const cursorRows = raw.flatMap((opt, index) => (opt.cursor ? [index] : []));
  if (cursorRows.length !== 1) return null;

  // The question sits directly above the options.
  let q = first - 1;
  while (q >= 0 && lines[q]!.trim() === '') q -= 1;
  if (q < 0) return null;
  const question = lines[q]!.trim();
  if (!QUESTION_LINE.test(question) && !PERMISSION_TEXT.test(question)) return null;

  // The prompt block starts under the nearest ─── rule above the question. A
  // prompt taller than the screen has lost its rule and title off the top: it
  // is accepted as clipped only under the stricter rules below.
  const windowStart = Math.max(0, q - MAX_BLOCK_LINES);
  let rule = -1;
  for (let j = q - 1; j >= windowStart; j -= 1) {
    if (TOP_RULE_LINE.test(lines[j]!)) { rule = j; break; }
  }
  const clipped = rule < 0;
  if (clipped) {
    if (!QUESTION_LINE.test(question)) return null;
    if (!trailing.some((line) => CANCEL_HINT.test(line))) return null;
  }

  const blockStart = clipped ? windowStart : rule + 1;
  const rawBlock = lines.slice(blockStart, q).filter((line) => line.trim() !== '');
  if (rawBlock.length === 0) return null;
  const title = clipped ? null : rawBlock[0]!.trim();
  const fromMatch = title ? FROM_AGENT_SUFFIX.exec(title) : null;
  const header = title === null ? null : fromMatch ? fromMatch[1]!.trim() : title;
  const fromAgent = fromMatch ? fromMatch[2]!.trim() : null;

  const detailLines: string[] = [];
  const blockLines = (clipped ? rawBlock : rawBlock.slice(1)).map((line) => line.trim());
  let reason: string | null = null;
  let inReason = false;
  for (const rawLine of blockLines) {
    const hadBar = REASON_BAR.test(rawLine);
    const text = rawLine.replace(REASON_BAR, '');
    if (reason === null && REASON_TEXT.test(text)) { reason = text; inReason = true; continue; }
    // A long reason wraps onto further │ rows; they continue it, not the command.
    if (inReason && hadBar) { reason = `${reason} ${text}`; continue; }
    inReason = false;
    detailLines.push(text);
  }

  const options: PermissionPromptOption[] = raw.map((opt, index) => ({
    index,
    number: opt.number,
    label: opt.label,
    choice: index === 0 ? 'allow-once' : index === raw.length - 1 ? 'deny' : 'allow-always',
  }));

  // The full title (with its "from the … agent" suffix) keeps a subagent's
  // prompt distinct from an identical main-thread prompt shown right after it.
  // A clipped prompt has no title, so '(clipped)' stands in for it.
  // PAN-6195: the card shows the reason as the basis of the answer, so a changed reason is a changed prompt.
  const signature = `${title ?? '(clipped)'}::${detailLines.join('\n')}::${reason ?? ''}::${options.map((o) => `${o.number}:${o.label}`).join('|')}`;

  return { signature, header, fromAgent, clipped, detailLines, reason, blockLines, options, selectedIndex: cursorRows[0]! };
}

/**
 * Keys that answer `prompt` with `choice`: arrows from the ❯ row to the target
 * row, then Enter. Never digits (not guaranteed across versions) and never
 * Escape (it also dismisses other UI). Null when the prompt does not offer
 * `choice`.
 */
export function permissionKeystrokes(prompt: PermissionPrompt, choice: PermissionChoice): PermissionKey[] | null {
  const target = prompt.options.find((option) => option.choice === choice);
  if (!target) return null;
  const keys: PermissionKey[] = [];
  for (let i = prompt.selectedIndex; i < target.index; i += 1) keys.push('Down');
  for (let i = prompt.selectedIndex; i > target.index; i -= 1) keys.push('Up');
  keys.push('Enter');
  return keys;
}
