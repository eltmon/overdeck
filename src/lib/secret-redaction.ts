const API_KEY_PATTERN = /\b(?:sk-ant|sk-proj|sk-[A-Za-z0-9_-]{8})[A-Za-z0-9_-]+\b/g;
/** The last three: the token of a bot in Telegram, of one in Discord (PAN-8195), and the id with the secret of an app in Feishu or Lark (PAN-8196). */
const TOKEN_PATTERN = /(?:gh[oprsu]|github_pat|glpat|xox[baprs]|npm)[_-][A-Za-z0-9_-]{20,}|\b\d{8,12}:AA[A-Za-z0-9_-]{33}(?![A-Za-z0-9_-])|\b[MNO][A-Za-z0-9_-]{23,27}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,45}(?![A-Za-z0-9_-])|\bcli_[A-Za-z0-9]{10,40}:[A-Za-z0-9]{20,80}/g;
const AWS_ACCESS_KEY_PATTERN = /\bAKIA[0-9A-Z]{16}\b/g;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
const ENV_ASSIGNMENT_PATTERN = /\b([A-Z][A-Z0-9_]{0,127})\s*=\s*([^\s,;]+)/g;
const DATABASE_URL_PATTERN = /\b(?:postgres(?:ql)?|mysql|mongodb|redis):\/\/[^\s,;@]+:[^\s,;@]+@[^\s,;]+/gi;
const BASIC_AUTH_URL_PATTERN = /(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi;
const LABELLED_SECRET_PATTERN = /\b(password|passwd|api[_-]?key|private[_-]?key|secret|token)\s*[:=]\s*[^\s,;]+/gi;
const SEMGREP_TOKEN_PATTERN = /(?:\bSEMGREP_APP_TOKEN\s*=\s*|["']?semgrep_(?:token|api_key)["']?\s*[:=]\s*["']?|(?:^|\n)[ \t]*api_keys[ \t]*:[ \t]*\r?\n[ \t]+semgrep[ \t]*:[ \t]*["']?)([0-9a-f]{64})(?![0-9A-Za-z])/gm;
const SENSITIVE_ENV_NAME_PATTERN = /PASSWORD|PASSWD|API_KEY|SECRET|TOKEN/;
const MAX_REDACTION_INPUT_CHARS = 64 * 1024;
const MAX_REDACTION_SCAN_CHARS = 8 * 1024 * 1024;
const MAX_REDACTION_RANGES = 4_096;

interface RedactionRange {
  start: number;
  end: number;
  replacement: string;
}

function capturedMatchRange(match: RegExpExecArray, captureIndex: number): Pick<RedactionRange, 'start' | 'end'> | null {
  const captured = match[captureIndex];
  if (captured === undefined) return null;
  const captureOffset = match[0].indexOf(captured);
  if (captureOffset < 0) return null;
  const start = match.index + captureOffset;
  return { start, end: start + captured.length };
}

function collectRegexRanges(
  text: string,
  pattern: RegExp,
  ranges: RedactionRange[],
  replacement: string | ((match: RegExpExecArray) => string | null),
  captureIndex = 0,
): void {
  pattern.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const value = typeof replacement === 'string' ? replacement : replacement(match);
    if (value !== null) {
      const captured = capturedMatchRange(match, captureIndex);
      if (captured) ranges.push({ ...captured, replacement: value });
      if (ranges.length > MAX_REDACTION_RANGES) throw new Error('too many sensitive ranges');
    }
    if (match[0].length === 0) pattern.lastIndex += 1;
  }
}

function collectPrivateKeyRanges(text: string, ranges: RedactionRange[]): void {
  const beginPrefix = '-----BEGIN ';
  let offset = 0;
  while (offset < text.length) {
    const start = text.indexOf(beginPrefix, offset);
    if (start < 0) return;
    const headerEnd = text.indexOf('-----', start + beginPrefix.length);
    if (headerEnd < 0) {
      ranges.push({ start, end: text.length, replacement: '[REDACTED_PRIVATE_KEY]' });
      return;
    }
    const label = text.slice(start + beginPrefix.length, headerEnd);
    if (!label.endsWith('PRIVATE KEY')) {
      offset = headerEnd + 5;
      continue;
    }
    const endMarker = `-----END ${label}-----`;
    const markerStart = text.indexOf(endMarker, headerEnd + 5);
    const end = markerStart < 0 ? text.length : markerStart + endMarker.length;
    ranges.push({ start, end, replacement: '[REDACTED_PRIVATE_KEY]' });
    if (ranges.length > MAX_REDACTION_RANGES) throw new Error('too many sensitive ranges');
    offset = end;
  }
}

/**
 * Patterns whose presence blocks a Session Vault settlement (PAN-2609 P-8).
 * `ENV_ASSIGNMENT_PATTERN` and `LABELLED_SECRET_PATTERN` stay redaction-only:
 * `FOO=bar` and `token: x` appear in ordinary shell output in almost every
 * coding session, so blocking on them would refuse most sessions.
 */
export type SecretPatternName =
  | 'api-key'
  | 'token'
  | 'aws-access-key'
  | 'jwt'
  | 'database-url'
  | 'basic-auth-url'
  | 'semgrep-token'
  | 'private-key';

export interface SecretMatch {
  pattern: SecretPatternName;
  start: number;
  end: number;
}

const BLOCKING_REGEX_PATTERNS: ReadonlyArray<[SecretPatternName, RegExp, captureIndex?: number]> = [
  ['api-key', API_KEY_PATTERN],
  ['token', TOKEN_PATTERN],
  ['aws-access-key', AWS_ACCESS_KEY_PATTERN],
  ['jwt', JWT_PATTERN],
  ['database-url', DATABASE_URL_PATTERN],
  ['basic-auth-url', BASIC_AUTH_URL_PATTERN],
  ['semgrep-token', SEMGREP_TOKEN_PATTERN, 1],
];

/**
 * Locate every blocking-pattern match in `text`, sorted by offset. Returns
 * positions and pattern names only; callers must never echo the matched value.
 * Built from the same constants and collectors `redactSensitiveText` uses, so
 * the two never disagree about what a secret looks like.
 */
export function findSecretMatches(text: string): SecretMatch[] {
  const matches: SecretMatch[] = [];
  const privateKeyRanges: RedactionRange[] = [];
  collectPrivateKeyRanges(text, privateKeyRanges);
  for (const range of privateKeyRanges) {
    matches.push({ pattern: 'private-key', start: range.start, end: range.end });
  }
  for (const [pattern, regex, captureIndex] of BLOCKING_REGEX_PATTERNS) {
    const ranges: RedactionRange[] = [];
    collectRegexRanges(text, regex, ranges, '', captureIndex);
    for (const range of ranges) matches.push({ pattern, start: range.start, end: range.end });
  }
  return matches.sort((a, b) => a.start - b.start || b.end - a.end);
}

function collectRedactionRanges(text: string): RedactionRange[] {
  const ranges: RedactionRange[] = [];
  collectPrivateKeyRanges(text, ranges);
  collectRegexRanges(text, API_KEY_PATTERN, ranges, '[REDACTED_API_KEY]');
  collectRegexRanges(text, TOKEN_PATTERN, ranges, '[REDACTED_TOKEN]');
  collectRegexRanges(text, AWS_ACCESS_KEY_PATTERN, ranges, '[REDACTED_AWS_KEY]');
  collectRegexRanges(text, JWT_PATTERN, ranges, '[REDACTED_JWT]');
  collectRegexRanges(text, ENV_ASSIGNMENT_PATTERN, ranges, match => (
    match[1] === 'DATABASE_URL' || SENSITIVE_ENV_NAME_PATTERN.test(match[1] ?? '')
      ? `${match[1]}=[REDACTED]`
      : null
  ));
  collectRegexRanges(text, DATABASE_URL_PATTERN, ranges, '[REDACTED_DATABASE_URL]');
  collectRegexRanges(text, BASIC_AUTH_URL_PATTERN, ranges, match => `${match[1]}[REDACTED]@`);
  collectRegexRanges(text, LABELLED_SECRET_PATTERN, ranges, match => `${match[1]}=[REDACTED]`);
  collectRegexRanges(text, SEMGREP_TOKEN_PATTERN, ranges, '[REDACTED_SEMGREP_TOKEN]', 1);
  return ranges.sort((a, b) => a.start - b.start || b.end - a.end);
}

function redactRange(text: string, start: number, end: number, ranges: readonly RedactionRange[]): string {
  const parts: string[] = [];
  let offset = start;
  for (const range of ranges) {
    if (range.end <= start) continue;
    if (range.start >= end) break;
    const visibleStart = Math.max(start, range.start);
    if (visibleStart > offset) parts.push(text.slice(offset, visibleStart));
    if (range.end > offset) parts.push(range.replacement);
    offset = Math.max(offset, range.end);
    if (offset >= end) break;
  }
  if (offset < end) parts.push(text.slice(offset, end));
  return parts.join('');
}

export function redactSensitiveText(text: string): string {
  if (text.length > MAX_REDACTION_SCAN_CHARS) return '[REDACTION_INPUT_TOO_LARGE]';

  let ranges: RedactionRange[];
  try {
    ranges = collectRedactionRanges(text);
  } catch {
    return '[REDACTION_INPUT_REDACTED]';
  }

  if (text.length <= MAX_REDACTION_INPUT_CHARS) {
    return redactRange(text, 0, text.length, ranges).slice(0, MAX_REDACTION_INPUT_CHARS);
  }
  const half = MAX_REDACTION_INPUT_CHARS / 2;
  const head = redactRange(text, 0, half, ranges).slice(0, half);
  const tail = redactRange(text, text.length - half, text.length, ranges).slice(-half);
  return `${head}\n[REDACTION_INPUT_TRUNCATED]\n${tail}`;
}
