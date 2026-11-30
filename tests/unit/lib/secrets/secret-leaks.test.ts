/**
 * PAN-5720 (F-20): a provider key never reaches a log line, a shell command string or an error
 * message, and a launcher that can hold one is never world-readable.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const SENTINEL = ['sk', 'kimi', 'SENTINEL123', '0123456789'].join('-');
const execFileCalls = vi.hoisted(() => [] as Array<{ file: string; args: string[] }>);
const execFileFails = vi.hoisted(() => ({ value: false }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const kCustom = Symbol.for('nodejs.util.promisify.custom');
  const execFile = ((file: string, args: string[], ...rest: unknown[]) => {
    const callback = rest.find((r) => typeof r === 'function') as ((e: unknown, so?: string, se?: string) => void) | undefined;
    callback?.(null, '', '');
  }) as unknown as typeof actual.execFile;
  (execFile as unknown as Record<symbol, unknown>)[kCustom] = async (file: string, args: string[]) => {
    execFileCalls.push({ file, args });
    if (execFileFails.value) {
      const error = Object.assign(new Error(`Command failed: ${file} ${args.join(' ')}\nduplicate session: agent-x`), { stderr: `duplicate session: agent-x (${args.join(' ')})` });
      throw error;
    }
    return { stdout: '', stderr: '' };
  };
  return { ...actual, execFile };
});

import { configLoadErrorSummary } from '../../../../src/lib/config-yaml/load-error-summary.js';
import yaml from 'js-yaml';
import { parseDocument } from 'yaml';
import { parseConfigDocument } from '../../../../src/lib/model-presets/plan.js';
import { readShareUrl } from '../../../../src/lib/sharing/share-service.js';
import { readDirectoryUrl } from '../../../../src/lib/anywhere/directory-config.js';
import { tmuxCreateSession } from '../../../../src/lib/runtimes/tmux-cli.js';
import { writeLauncherScriptAtomic } from '../../../../src/lib/agents/runtime-command.js';
import { providerExportLine } from '../../../../src/lib/agents/provider-env.js';
import { redactEnvValues } from '../../../../src/lib/child-env.js';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pan-5720-'));
  execFileCalls.length = 0;
  execFileFails.value = false;
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe('secrets stay out of logs, command lines and world-readable files (PAN-5720)', () => {
  it('summarises a malformed config.yaml by reason and position only', () => {
    let error: unknown;
    try {
      yaml.load(`api_keys:\n  kimi: ${SENTINEL}\n  bad: : x\n`);
    } catch (caught) {
      error = caught;
    }
    // The raw js-yaml error quotes the source around the fault, key included: what used to be logged.
    expect(String((error as Error).message)).toContain(SENTINEL);
    const summary = configLoadErrorSummary(error);
    expect(summary).toMatch(/line \d+, column \d+/);
    expect(summary).not.toContain(SENTINEL);
    expect(configLoadErrorSummary(Object.assign(new Error('x'), { code: 'EACCES' }))).toBe('EACCES');
  });

  it('starts a tmux session with the env as -e argv, never inside the shell command', async () => {
    await tmuxCreateSession('agent-x', dir, 'claude --resume', { KIMI_API_KEY: SENTINEL });
    const call = execFileCalls.find((c) => c.file === 'tmux');
    expect(call?.args).toContain(`KIMI_API_KEY=${SENTINEL}`);
    expect(call?.args.at(-1)).toBe(`bash -lc 'claude --resume'`);
    expect(call?.args.at(-1)).not.toContain(SENTINEL);
  });

  it('reports a failed tmux session without the env values', async () => {
    execFileFails.value = true;
    const error = await tmuxCreateSession('agent-x', dir, 'claude', { KIMI_API_KEY: SENTINEL }).catch((e: Error) => e);
    expect(String(error)).toContain('duplicate session');
    expect(String(error)).not.toContain(SENTINEL);
  });

  it('writes a launcher owner-only, even over a world-readable one', async () => {
    const launcher = join(dir, 'launcher.sh');
    writeFileSync(launcher, 'old', { mode: 0o755 });
    chmodSync(launcher, 0o755);
    await writeLauncherScriptAtomic(launcher, `export KIMI_API_KEY='${SENTINEL}'\n`);
    expect(statSync(launcher).mode & 0o077).toBe(0);
  });

  it('quotes an export so $ and backticks in a key stay literal', () => {
    const value = 'k$(touch pwned)`id`\'q';
    const out = execFileSync('bash', ['-c', `${providerExportLine('K', value)}; printf %s "$K"`], { cwd: dir, encoding: 'utf-8' });
    expect(out).toBe(value);
  });

  it('redacts env values from a tmux error message (the main backend createSession)', () => {
    const message = `Command failed: tmux new-session -e ANTHROPIC_AUTH_TOKEN=${SENTINEL} -e TERM=xterm\nduplicate session: agent-x`;
    const redacted = redactEnvValues(message, [SENTINEL, 'xterm']);
    expect(redacted).not.toContain(SENTINEL);
    expect(redacted).toContain('duplicate session');
    expect(redacted).toContain('TERM=xterm');
  });

  it('redacts the longer of two env values that share a prefix in full', () => {
    const short = 'sk-prefix-0123';
    const long = `${short}-TAIL-SECRET-456`;
    expect(redactEnvValues(`a=${short} b=${long}`, [short, long])).toBe('a=[REDACTED] b=[REDACTED]');
  });

  it('summarises a yaml-package parse error by code and position, never the failing line', () => {
    const doc = parseDocument(`api_keys:\n  kimi: ${SENTINEL} x: y\n`);
    expect(doc.errors.length).toBeGreaterThan(0);
    // The raw YAMLParseError quotes the failing line, key included: what used to reach logs and bodies.
    expect(doc.errors[0]!.message).toContain(SENTINEL);
    expect(configLoadErrorSummary(doc.errors[0])).toMatch(/^[A-Z_]+ at line \d+, column \d+$/);
    expect(configLoadErrorSummary(doc.errors[0])).not.toContain(SENTINEL);
    // The model-presets parser (its message reaches a 500 body) uses the summary.
    expect(() => parseConfigDocument(`api_keys:\n  kimi: ${SENTINEL} x: y\n`)).toThrow(/does not parse: [A-Z_]+ at line/);
    let thrown = '';
    try { parseConfigDocument(`api_keys:\n  kimi: ${SENTINEL} x: y\n`); } catch (e) { thrown = String(e); }
    expect(thrown).not.toContain(SENTINEL);
  });

  it('keeps a malformed config.yaml out of the share and directory URL errors', async () => {
    const saved = process.env.OVERDECK_HOME;
    process.env.OVERDECK_HOME = dir;
    try {
      writeFileSync(join(dir, 'config.yaml'), `api_keys:\n  kimi: ${SENTINEL}\n  bad: : x\n`);
      const share = await readShareUrl();
      const directory = await readDirectoryUrl();
      expect('error' in share && share.error).toMatch(/Cannot parse config.yaml: .*line \d+/);
      expect(JSON.stringify(share)).not.toContain(SENTINEL);
      expect(JSON.stringify(directory)).not.toContain(SENTINEL);
      expect('error' in directory && directory.error).toMatch(/Cannot parse config.yaml/);
    } finally {
      if (saved === undefined) delete process.env.OVERDECK_HOME;
      else process.env.OVERDECK_HOME = saved;
    }
  });
});
