/**
 * What a harness CLI's update command printed, made readable (PAN-6906).
 *
 * A leaf that imports only `node:util`: the launch gate loads it through
 * `harness-update-runner.ts`, so it must never reach `harness-binary.ts`.
 */
import { stripVTControlCharacters } from 'node:util';

/** The one-line reason keeps this much. */
export const FAILURE_LINE_MAX_CHARS = 300;

export type UpdateFailureCause = 'temporary' | 'operator' | 'other';

export interface UpdateFailureSummary {
  /** One readable line without a final period. */
  line: string;
  cause: UpdateFailureCause;
}

/** Box drawing, blocks, geometric shapes and braille (banners, rails, bullets, spinners) at either end of a line. */
const DECORATION = /^[\s\u2500-\u25FF\u2800-\u28FF]+|[\s\u2500-\u25FF\u2800-\u28FF]+$/g;

/** Update output as plain text lines: no terminal codes, no banner lines, no blank lines. */
export function cleanUpdateOutput(raw: string): string {
  return stripVTControlCharacters(raw)
    .replace(/\r/g, '\n') // a progress bar redraws its line with \r
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    .split('\n')
    .map((line) => line.replace(DECORATION, ''))
    .filter((line) => line !== '')
    .join('\n');
}

const NO_ACCESS = /\b(?:EACCES|EPERM|EROFS|ENOSPC|EDQUOT)\b|permission denied|operation not permitted|read-only file system|no space left on device|disk quota exceeded|(?:not|n't) writable|writable: false/i;
const HTTP_STATUS = /\b(?:status(?: code)?|HTTP(?:\/\d(?:\.\d)?)?|error(?: code)?|code)\W{0,3}E?(?:403|429|5\d\d)\b/i;
const NETWORK = /\b(?:ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|ESOCKETTIMEDOUT|EIDLETIMEOUT|ENETUNREACH|ENETDOWN|EHOSTUNREACH)\b|rate limit|too many requests|service unavailable|bad gateway|time(?:d[ -]?|-)?out\b|fetch failed|transport error|network error|network is unreachable|socket hang up|connection (?:refused|reset|closed)|(?:could not|couldn't|failed to) (?:reach|connect|resolve (?:host|hostname|address|dns|proxy)\b|check for updates|get the latest version)|unable to connect|no such host|name resolution|error sending request/i;
const MANUAL_ONLY = /\bupdate (?:it )?manually\b/i;
const ERROR_WORD = /\b(?:error|failed|fatal|cannot|can't|could not|couldn't|unable|denied)\b/i;

/** D-1: the first match decides. */
const CAUSES: ReadonlyArray<readonly [UpdateFailureCause, readonly RegExp[]]> = [
  ['operator', [NO_ACCESS]],
  ['temporary', [HTTP_STATUS, NETWORK]],
  ['operator', [MANUAL_ONLY]],
];

function withoutFinalPeriod(line: string): string {
  return line.endsWith('.') ? line.slice(0, -1) : line;
}

function shorten(line: string): string {
  return line.length > FAILURE_LINE_MAX_CHARS ? `${line.slice(0, FAILURE_LINE_MAX_CHARS - 1)}\u2026` : line;
}

/** Turns a harness update command's raw output into one readable line and a cause. */
export function describeUpdateFailure(output: string, fallback: string): UpdateFailureSummary {
  const lines = cleanUpdateOutput(output)
    .split('\n')
    .filter((line) => line !== '' && !line.startsWith('Command failed:'));

  for (const [cause, patterns] of CAUSES) {
    const matches = lines.filter((line) => patterns.some((pattern) => pattern.test(line)));
    if (matches.length === 0) continue;
    const longest = matches.reduce((best, line) => (line.length > best.length ? line : best));
    return { line: shorten(withoutFinalPeriod(longest)), cause };
  }

  const firstErrorLine = lines.find((line) => ERROR_WORD.test(line));
  const line = firstErrorLine ?? lines[lines.length - 1] ?? fallback;
  return { line: shorten(withoutFinalPeriod(line)), cause: 'other' };
}
