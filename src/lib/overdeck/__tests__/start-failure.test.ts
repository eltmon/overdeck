/** PAN-8476: a failed start says why. */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { explainStartFailure, launchStderrFile, readLaunchOutput, startFailureText } from '../start-failure.js';

const SESSION = 'conv-x';
const STARTED = Date.parse('2027-01-01T12:00:00.000Z');
const noPane = async () => { throw new Error('the pane is gone'); };
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'start-failure-'));
  vi.stubEnv('OVERDECK_HOME', home);
  mkdirSync(join(home, 'agents', SESSION), { recursive: true });
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function writeStderr(text: string, at = STARTED + 500) {
  writeFileSync(launchStderrFile(SESSION), text);
  utimesSync(launchStderrFile(SESSION), at / 1000, at / 1000);
}

describe('explainStartFailure', () => {
  const exited = 'Codex app-server session conv-x exited before readiness.';
  it.each([
    [`${exited}\n\nError: Cannot find module 'C:\\x\\dist\\codex-app-server-host.js'`, 'a part of Overdeck is missing', true],
    [`${exited}\n\nError [ERR_MODULE_NOT_FOUND]: Cannot find package 'ws' imported from /app/node_modules/@overdeck/core/dist/acp-host.js`, 'a part of Overdeck is missing', true],
    [`${exited}\n\nError: Cannot find module 'C:\\Users\\O'Brien\\Overdeck\\resources\\dist\\codex-app-server-host.js'`, 'a part of Overdeck is missing', true],
    [`${exited}\n\nError [ERR_MODULE_NOT_FOUND]: Cannot find module '/Applications/Overdeck.app/Contents/Resources/dist/a-1.js' imported from /Applications/Overdeck.app/Contents/Resources/dist/acp-host.js`, 'a part of Overdeck is missing', true],
    ["Timed out waiting for Codex.\n\nError: Cannot find module '/home/j/hooks/dist/notify.js'\n  code: 'ERR_MODULE_NOT_FOUND'", 'did not answer in time', false],
    ['Timed out waiting for Codex.\n\nmy-plugin requires Node.js 24 or newer', 'did not answer in time', false],
    [`${exited}\n\nError loading config.toml: too few unicode value digits`, 'cannot read its settings file', false],
    [`${exited}\n\nError: Codex CLI 0.100.0 is unsupported; upgrade to 0.144.0 or newer.`, 'it is too old', true],
    ['Error: model claude-x requires Claude Code 2.1.255 or newer', 'it is too old', true],
    [`${exited}\n\n401 Unauthorized`, 'it is not signed in', false],
    ['ENOSPC: no space left on device, write', 'the disk is full', false],
    ["EPERM: operation not permitted, symlink 'a' -> 'b'", 'refused access to a file', false],
    ['spawn codex ENOENT', 'a program is missing', false],
    ['Timed out waiting for Codex app-server readiness for conv-x. Last state: unknown.', 'did not answer in time', false],
    ['Kimi Code did not become interactive in conv-x within the startup window.', 'did not answer in time', false],
    [`${exited}\n\nsomething nobody expected`, 'stopped before it was ready', false],
    ['something nobody expected', 'Codex did not start', false],
    [null, 'Codex did not start', false],
  ])('%s', (text, says, final) => {
    const failure = explainStartFailure('Codex', text);
    expect(failure.line).toContain(says);
    expect(failure.line).toMatch(/^Codex /);
    expect(failure.final).toBe(final);
  });
});

describe('readLaunchOutput', () => {
  it('returns what the host wrote when its pane is gone', async () => {
    writeStderr('\u001b[31mError: Cannot find module\u001b[0m\n\n  at x\n');
    expect(await readLaunchOutput(SESSION, STARTED, noPane)).toBe('Error: Cannot find module\n  at x');
  });

  it('leaves out the errors of an earlier launch', async () => {
    writeStderr('old', STARTED - 60_000);
    writeFileSync(join(home, 'agents', SESSION, 'appserver-events.jsonl'), [
      JSON.stringify({ ts: '2027-01-01T11:00:00.000Z', type: 'stderr', message: 'old error' }),
      JSON.stringify({ ts: '2027-01-01T12:00:01.000Z', type: 'notification', message: 'no error' }),
      JSON.stringify({ ts: '2027-01-01T12:00:02.000Z', type: 'stderr', message: 'Error loading config.toml' }),
      '',
    ].join('\n'));
    expect(await readLaunchOutput(SESSION, STARTED, noPane)).toBe('Error loading config.toml');
  });

  it('reads the pane of a tool that draws its own screen', async () => {
    expect(await readLaunchOutput(SESSION, STARTED, async () => 'zsh: killed\n')).toBe('zsh: killed');
  });

  it('hides a secret that the cut goes through', async () => {
    const secret = `ghp_${'a1B2'.repeat(9)}`;
    for (let rest = 1_960; rest < 2_000; rest += 1) {
      writeStderr(`token ${secret}${' '.repeat(rest - 30)}${'x'.repeat(29)}.`);
      expect(await readLaunchOutput(SESSION, STARTED, noPane)).not.toMatch(/a1B2/);
    }
  });

  it('keeps the last 20 lines, and answers nothing when there is nothing', async () => {
    writeStderr(Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n'));
    expect((await readLaunchOutput(SESSION, STARTED, noPane)).split('\n')).toEqual(Array.from({ length: 20 }, (_, i) => `line ${i + 30}`));
    writeStderr('');
    expect(await readLaunchOutput(SESSION, STARTED, noPane)).toBe('');
  });
});

describe('startFailureText', () => {
  it('keeps the cause first and hides secrets and the home folder', () => {
    const secret = ['sk', 'proj', 'a'.repeat(40)].join('-');
    const text = startFailureText('It exited before readiness.', `OPENAI_API_KEY=${secret}\n${homedir()}/x`);
    expect(text).toMatch(/^It exited before readiness\.\n\n/);
    expect(text).not.toContain(secret);
    expect(text).toContain('~/x');
  });

  // No known shape, as a gateway or an MCP server hands them out.
  const OPAQUE = 'f3A9kQ7zLm2XvB8nR4tY';
  it.each([
    `request failed: Authorization: Bearer ${OPAQUE}`,
    `headers: {"authorization":"Bearer ${OPAQUE}","accept":"*/*"}`,
    `body: "{\\"Authorization\\":\\"Bearer ${OPAQUE}\\"}"`,
    `Authorization: Basic ${OPAQUE}==`,
    `authorization: ${OPAQUE}`,
    `the server refused bearer ${OPAQUE}.`,
    `{"api_key":"${OPAQUE}","model":"m"}`,
    `{ 'x-api-key': '${OPAQUE}' }`,
    `{"accessToken": "${OPAQUE}\\"${OPAQUE}"}`,
    `{"client_secret":"${OPAQUE}`,
  ])('hides the secret in %s', async (line) => {
    writeStderr(`first\n${line}\nlast`);
    const output = await readLaunchOutput(SESSION, STARTED, noPane);
    for (const text of [output, startFailureText(line, ''), startFailureText('It exited.', output)]) {
      expect(text).not.toContain(OPAQUE);
      expect(text).toContain('[REDACTED]');
    }
    expect(output).toMatch(/^first\n[^]*\nlast$/);
  });

  const WORDS = ['correct', 'horse', 'battery'].join('-');
  it.each([
    `Authorization: Bearer ${WORDS}`,
    `{"password":"{${OPAQUE}"}`,
    `{"token":"$${OPAQUE}"}`,
    `unknown argument; got --api-key ${OPAQUE}`,
  ])('keeps no secret in %s', (line) => {
    const text = startFailureText(line, '');
    expect(text).not.toContain(OPAQUE);
    expect(text).not.toContain(WORDS);
  });

  it('leaves text without a secret as it is', () => {
    const text = 'HTTP 401: bearer auth is off\n{"error":"no such model","tokens":12}\nauthorization failed';
    expect(startFailureText(text, '')).toBe(text);
  });

  it('does not repeat output that the cause already holds', () => {
    expect(startFailureText('It exited. Last output: boom', 'boom')).toBe('It exited. Last output: boom');
  });
});
