import { describe, expect, it } from 'vitest';

import { FAILURE_LINE_MAX_CHARS, cleanUpdateOutput, describeUpdateFailure } from '../../../../src/lib/fleet/harness-update-output.js';

const FALLBACK = 'exited with code 1';

describe('cleanUpdateOutput (PAN-6906 FR-1)', () => {
  it('turns \\r progress redraws into separate lines', () => {
    expect(cleanUpdateOutput('10%\r20%\rdone')).toBe('10%\n20%\ndone');
  });

  it('removes terminal codes, banner lines and blank lines from the real OpenCode 403 output', () => {
    const cleaned = cleanUpdateOutput(OPENCODE_403_OUTPUT);
    expect(cleaned).not.toMatch(/\x1b/);
    expect(cleaned).not.toMatch(/[\u2500-\u25FF\u2800-\u28FF]/u);
    expect(cleaned).toContain('StatusCode: non 2xx status code (403 GET https://api.github.com/repos/anomalyco/opencode/releases/latest)');
  });

  it('returns an empty string for empty input', () => {
    expect(cleanUpdateOutput('')).toBe('');
  });
});

// The real shape captured during planning (PAN-6906 "Problem, with evidence"): rail
// lines, an ANSI reset, the U+2800 banner line, two more banner lines, the coloured
// "Error:", the "StatusCode:" line, "Command failed:", then the whole stderr again
// (execFile's error.message repeats it — see fact 2 in the PRD).
const OPENCODE_403_OUTPUT = [
  '\u250c  Upgrade',
  '\u2502',
  '\u25cf  Using method: curl',
  '\x1b[0m',
  '  \u2800                                \u2584     ',
  '  \u2588\u2580\u2580\u2588 \u2588\u2580\u2580\u2588 \u2588\u2580\u2580\u2588 \u2588\u2580\u2580\u2584 \u2588\u2580\u2580\u2580 \u2588\u2580\u2580\u2588 \u2588\u2580\u2580\u2588 \u2588\u2580\u2580\u2588',
  '  \u2588\u2580\u2580\u2584 \u2588\u2591\u2591\u2588 \u2588\u2584\u2584\u2584 \u2588\u2591\u2591\u2588 \u2588\u2591\u2591\u2591 \u2588\u2591\u2591\u2588 \u2588\u2584\u2584\u2580 \u2588\u2584\u2584\u2588',
  '',
  '\x1b[91m\x1b[1mError: \x1b[0mUnexpected error',
  '',
  'StatusCode: non 2xx status code (403 GET https://api.github.com/repos/anomalyco/opencode/releases/latest)',
  '',
  'Command failed: /home/user/.opencode/bin/opencode upgrade',
  '\x1b[91m\x1b[1mError: \x1b[0mUnexpected error',
  '',
  'StatusCode: non 2xx status code (403 GET https://api.github.com/repos/anomalyco/opencode/releases/latest)',
].join('\n');

describe('describeUpdateFailure (PAN-6906 FR-2, FR-3)', () => {
  it('reads the real OpenCode 403 output as a temporary cause naming the status and the address', () => {
    expect(describeUpdateFailure(OPENCODE_403_OUTPUT, FALLBACK)).toEqual({
      cause: 'temporary',
      line: 'StatusCode: non 2xx status code (403 GET https://api.github.com/repos/anomalyco/opencode/releases/latest)',
    });
  });

  // Captured during planning in a read-only sandbox with no network and an empty
  // home directory (PAN-6906 "Output of the other updaters when they fail").
  it.each([
    [
      'opencode upgrade',
      'Error: Unexpected error\nTransport error (GET https://api.github.com/repos/anomalyco/opencode/releases/latest)',
      'Transport error (GET https://api.github.com/repos/anomalyco/opencode/releases/latest)',
      'temporary',
    ],
    [
      'kimi upgrade --yes',
      'error: failed to check for updates: fetch failed',
      'error: failed to check for updates: fetch failed',
      'temporary',
    ],
    [
      'grok update',
      "Error: Couldn't reach the Grok CLI update server. Check your internet connection and try again.",
      "Error: Couldn't reach the Grok CLI update server. Check your internet connection and try again",
      'temporary',
    ],
    [
      'npm view / npm install -g',
      [
        'npm error code ENOTFOUND',
        'npm error syscall getaddrinfo',
        'npm error errno ENOTFOUND',
        'npm error network request to https://registry.npmjs.org/opencode-ai failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org',
        'npm error network This is a problem related to network connectivity.',
        'npm error network In most cases you are behind a proxy or have bad network settings.',
        'npm error network',
        "npm error network If you are behind a proxy, please make sure that the",
        "npm error network 'proxy' config is set properly.  See: 'npm help config'",
        'npm error A complete log of this run can be found in:',
        'npm error     /home/user/.npm/_logs/2026-01-01T00_00_00_000Z-debug-0.log',
      ].join('\n'),
      'npm error network request to https://registry.npmjs.org/opencode-ai failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org',
      'temporary',
    ],
    [
      'agy update',
      'Error: directory /home/u/.local/bin is not fully accessible (readable: true, writable: false)',
      'Error: directory /home/u/.local/bin is not fully accessible (readable: true, writable: false)',
      'operator',
    ],
    [
      'claude update',
      "Warning: Can't auto-update: npm global folder isn't writable",
      "Warning: Can't auto-update: npm global folder isn't writable",
      'operator',
    ],
    [
      'codex update',
      'Error: Could not detect the Codex installation method. Please update manually: https://developers.openai.com/codex/cli/',
      'Error: Could not detect the Codex installation method. Please update manually: https://developers.openai.com/codex/cli/',
      'operator',
    ],
  ])('captured %s output', (_name, output, expectedLine, expectedCause) => {
    expect(describeUpdateFailure(output, FALLBACK)).toEqual({ line: expectedLine, cause: expectedCause });
  });

  it('treats npm E503 as temporary', () => {
    const output = ['npm error code E503', 'npm error 503 Service Unavailable - GET https://registry.npmjs.org/opencode-ai'].join('\n');
    expect(describeUpdateFailure(output, FALLBACK).cause).toBe('temporary');
  });

  it('treats a curl 429 as temporary', () => {
    expect(describeUpdateFailure('curl: (22) The requested URL returned error: 429', FALLBACK).cause).toBe('temporary');
  });

  it('treats npm E404 as other, using the first line', () => {
    const output = ['npm error code E404', 'npm error 404 Not Found'].join('\n');
    expect(describeUpdateFailure(output, FALLBACK)).toEqual({ line: 'npm error code E404', cause: 'other' });
  });

  it('treats an npm ERESOLVE dependency conflict as other, not a network error', () => {
    const output = [
      'npm error code ERESOLVE',
      'npm error ERESOLVE could not resolve',
      'npm error Could not resolve dependency:',
    ].join('\n');
    expect(describeUpdateFailure(output, FALLBACK)).toEqual({ line: 'npm error code ERESOLVE', cause: 'other' });
  });

  it('treats the end of the captured claude update output as temporary', () => {
    const output = ["Couldn't check for updates", "Couldn't get the latest version from the npm registry"].join('\n');
    expect(describeUpdateFailure(output, FALLBACK).cause).toBe('temporary');
  });

  it('does not mistake a version number for an HTTP status', () => {
    expect(describeUpdateFailure('updated 1.0.500 broken', FALLBACK).cause).toBe('other');
  });

  it('returns the fallback for empty output', () => {
    expect(describeUpdateFailure('', FALLBACK)).toEqual({ line: FALLBACK, cause: 'other' });
  });

  it('shortens a long line to 300 characters ending with an ellipsis', () => {
    const { line } = describeUpdateFailure('x'.repeat(500), FALLBACK);
    expect(line).toHaveLength(FAILURE_LINE_MAX_CHARS);
    expect(line.endsWith('\u2026')).toBe(true);
  });

  it('treats a line with both EACCES and ETIMEDOUT as operator', () => {
    expect(describeUpdateFailure('EACCES after ETIMEDOUT waiting for the lock', FALLBACK).cause).toBe('operator');
  });
});
