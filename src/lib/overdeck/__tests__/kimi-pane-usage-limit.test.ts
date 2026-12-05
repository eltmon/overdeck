/** PAN-6057 WI-7: Kimi Code prints usage-limit errors to the pane only. */
import { describe, expect, it } from 'vitest';
import { kimiUsageLimitFromPane } from '../kimi-pane-usage-limit.js';

const ERROR_LINE = "Server: Error code: 403 - You've reached your 5-hour usage limit";

function pane(...lines: string[]): string {
  return lines.join('\n');
}

describe('kimiUsageLimitFromPane (PAN-6057)', () => {
  it('returns the Server: line as headline and key (kimi-pane.ac1)', () => {
    const screen = pane('• Reading files…', '', `\x1b[31m${ERROR_LINE}\x1b[0m`, '', 'eltmon@kimi ❯ ');
    expect(kimiUsageLimitFromPane(screen)).toEqual({ headline: ERROR_LINE, key: ERROR_LINE });
  });

  it('matches the LLM provider error: prefix with a 429 rate limit', () => {
    const line = 'LLM provider error: Error code: 429 - rate limit reached for requests';
    expect(kimiUsageLimitFromPane(pane('working', line))?.headline).toBe(line);
  });

  it('returns null when usage-limit text appears without the error prefix (kimi-pane.ac2)', () => {
    const screen = pane('The 403 usage limit error shows up when the plan runs out.', 'Error code: 429 quota');
    expect(kimiUsageLimitFromPane(screen)).toBeNull();
  });

  it('returns null for a prefixed error that is not a limit', () => {
    expect(kimiUsageLimitFromPane(pane('Server: Error code: 403 - Forbidden'))).toBeNull();
  });

  it('returns null when the matching line is older than the last 15 non-empty lines (kimi-pane.ac3)', () => {
    const later = Array.from({ length: 15 }, (_, index) => `output line ${index}`);
    expect(kimiUsageLimitFromPane(pane(ERROR_LINE, '', ...later))).toBeNull();
    expect(kimiUsageLimitFromPane(pane(ERROR_LINE, ...later.slice(1)))?.key).toBe(ERROR_LINE);
  });

  it('caps the headline at 200 characters', () => {
    const long = `${ERROR_LINE} ${'x'.repeat(400)}`;
    expect(kimiUsageLimitFromPane(long)?.headline).toHaveLength(200);
  });
});
