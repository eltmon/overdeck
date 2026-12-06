/**
 * Kimi Code usage-limit detection from the pane (PAN-6057 WI-7).
 *
 * Kimi Code writes no error record to its wire transcript: kimi-cli prints
 * provider errors to the terminal only (`ui/shell/__init__.py`: a 403 prints
 * `Server: <error>`, other provider errors `LLM provider error: <error>`). So
 * the hold reads the pane and asks this matcher whether its newest lines hold
 * such an error that names a usage limit.
 *
 * Only lines that start with one of those prefixes count, so a conversation
 * that merely talks about usage limits never matches. Only the last 15
 * non-empty lines are read, so an old error scrolled up by later output does
 * not either.
 *
 * CP-1: no real Kimi limit pane was available when this shipped; the
 * prefixes come from kimi-cli's source.
 */
const ANSI_PATTERN = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const RECENT_LINES = 15;
const HEADLINE_MAX = 200;
const PREFIX = /^(Server:|LLM provider error:)/;
const STATUS = /\b(403|429)\b/;
const LIMIT_TEXT = /usage limit|rate limit|quota/i;

export interface KimiPaneUsageLimit {
  /** The error line, at most 200 characters. */
  readonly headline: string;
  /** The entry's identity: the same line, so a new error makes a new entry. */
  readonly key: string;
}

export function kimiUsageLimitFromPane(screen: string): KimiPaneUsageLimit | null {
  const lines = screen
    .replace(ANSI_PATTERN, '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-RECENT_LINES);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!;
    if (PREFIX.test(line) && STATUS.test(line) && LIMIT_TEXT.test(line)) {
      const headline = line.slice(0, HEADLINE_MAX);
      return { headline, key: headline };
    }
  }
  return null;
}
