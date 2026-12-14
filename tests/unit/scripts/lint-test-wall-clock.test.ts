import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SCRIPT_SOURCE = new URL('../../../scripts/lint-test-wall-clock.mjs', import.meta.url);

// Built from pieces so this test file's own source never contains a literal
// pattern the script under test would match when it scans this very file.
const VI_PREFIX = 'vi' + '.';
const WAIT_FOR = 'wait' + 'For';
const EXPECT_PREFIX = 'expect' + '.';
const POLL = 'poll' + '(';
const SET_TIMEOUT = 'set' + 'Timeout';
const NOW_CALL = 'now' + '()';

function makeTempWorkspace(): string {
  return mkdtempSync(join(tmpdir(), 'lint-test-wall-clock-'));
}

function installScript(root: string): void {
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(join(root, 'scripts', 'lint-test-wall-clock.mjs'), readFileSync(SCRIPT_SOURCE, 'utf-8'));
}

function writeFixture(root: string, path: string, content: string): void {
  const filePath = join(root, path);
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, content);
}

function writeBaselineFixture(root: string, rows: Array<[number, string]>): void {
  const lines = [
    '# Wall-clock wait ratchet (PAN-6580). Rows: <count> <path>.',
    '# Lower with: node scripts/lint-test-wall-clock.mjs --update',
    ...rows.map(([count, path]) => `${count} ${path}`),
  ];
  writeFileSync(join(root, 'scripts', 'test-wall-clock-baseline.txt'), `${lines.join('\n')}\n`);
}

function readBaselineFixture(root: string): string {
  return readFileSync(join(root, 'scripts', 'test-wall-clock-baseline.txt'), 'utf-8');
}

function run(root: string, args: string[] = []): { ok: boolean; output: string } {
  const script = join(root, 'scripts', 'lint-test-wall-clock.mjs');
  const result = spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf-8' });
  return { ok: result.status === 0, output: [result.stdout, result.stderr].join('\n') };
}

function waitForLines(n: number): string {
  return Array.from({ length: n }, () => `${VI_PREFIX}${WAIT_FOR}(() => true);`).join('\n') + '\n';
}

function expectPollLine(): string {
  return `${EXPECT_PREFIX}${POLL}() => true);\n`;
}

function setTimeoutCallbackLine(arg0: string, arg1: string): string {
  return `${SET_TIMEOUT}(${arg0}, ${arg1});\n`;
}

function expiryTimerLine(bodyCall: string, delayArg: string): string {
  return `${SET_TIMEOUT}(() => ${bodyCall}, ${delayArg});\n`;
}

function deadlineLine(): string {
  return `while (!done && Date.${NOW_CALL} < deadline) await tick();\n`;
}

function elapsedLine(): string {
  return `const elapsed = performance.${NOW_CALL} - start;\n`;
}

function excludedTimestampLine(): string {
  return `const x = new Date(Date.${NOW_CALL} - 60_000);\n`;
}

function exemptSetTimeoutLine(): string {
  return `${SET_TIMEOUT}(r, 5); // wall-clock-ok: mtime spacer\n`;
}

describe('lint-test-wall-clock.mjs', () => {
  it('fails when a new wall-clock wait has no baseline entry, naming the file and eventually()', () => {
    const root = makeTempWorkspace();
    installScript(root);
    writeFixture(root, 'tests/unit/a.test.ts', waitForLines(1));

    const { ok, output } = run(root);

    expect(ok).toBe(false);
    expect(output).toContain('tests/unit/a.test.ts has 1 wall-clock wait(s) but is not baselined');
    expect(output).toContain('eventually()');
  });

  it('passes once the file has a matching baseline row', () => {
    const root = makeTempWorkspace();
    installScript(root);
    writeFixture(root, 'tests/unit/a.test.ts', waitForLines(1));
    writeBaselineFixture(root, [[1, 'tests/unit/a.test.ts']]);

    const { ok, output } = run(root);

    expect(ok).toBe(true);
    expect(output).toContain('✓ test wall-clock guard passed');
  });

  it('fails when the count grows past its baseline row', () => {
    const root = makeTempWorkspace();
    installScript(root);
    writeFixture(root, 'tests/unit/grown.test.ts', waitForLines(2));
    writeBaselineFixture(root, [[1, 'tests/unit/grown.test.ts']]);

    const { ok, output } = run(root);

    expect(ok).toBe(false);
    expect(output).toContain('tests/unit/grown.test.ts has 2 wall-clock wait(s) (baseline 1)');
  });

  it('fails a stale row with --update in the message, then --update drops it and check passes', () => {
    const root = makeTempWorkspace();
    installScript(root);
    writeFixture(root, 'tests/unit/shrunk.test.ts', 'export {};\n');
    writeBaselineFixture(root, [[1, 'tests/unit/shrunk.test.ts']]);

    const check = run(root);
    expect(check.ok).toBe(false);
    expect(check.output).toContain('--update');

    const update = run(root, ['--update']);
    expect(update.ok).toBe(true);
    expect(readBaselineFixture(root)).not.toContain('tests/unit/shrunk.test.ts');

    const after = run(root);
    expect(after.ok).toBe(true);
  });

  it('--update never raises a row or adds a new file', () => {
    const root = makeTempWorkspace();
    installScript(root);
    writeFixture(root, 'tests/unit/grown.test.ts', waitForLines(2));
    writeFixture(root, 'tests/unit/new.test.ts', waitForLines(1));
    writeBaselineFixture(root, [[1, 'tests/unit/grown.test.ts']]);

    const update = run(root, ['--update']);
    expect(update.ok).toBe(true);
    expect(readBaselineFixture(root)).toContain('1 tests/unit/grown.test.ts');
    expect(readBaselineFixture(root)).not.toContain('tests/unit/new.test.ts');

    const check = run(root);
    expect(check.ok).toBe(false);
    expect(check.output).toContain('tests/unit/grown.test.ts has 2 wall-clock wait(s) (baseline 1)');
    expect(check.output).toContain('tests/unit/new.test.ts has 1 wall-clock wait(s) but is not baselined');
  });

  it('skips a line marked wall-clock-ok, and a literal-0 setTimeout callback sleep, but counts other callback sleeps', () => {
    const root = makeTempWorkspace();
    installScript(root);
    const content = [
      exemptSetTimeoutLine(),
      setTimeoutCallbackLine('r', '0'),
      setTimeoutCallbackLine('r', '5'),
      setTimeoutCallbackLine('resolve', '1_000'),
      setTimeoutCallbackLine('resolve', 'ms'),
    ].join('');
    writeFixture(root, 'tests/unit/sleeps.test.ts', content);

    const { ok, output } = run(root);

    expect(ok).toBe(false);
    expect(output).toContain('tests/unit/sleeps.test.ts has 3 wall-clock wait(s) but is not baselined');
  });

  it('counts one fixture per pattern, and excludes a fixture-timestamp subtraction', () => {
    const root = makeTempWorkspace();
    installScript(root);
    writeFixture(root, 'tests/unit/deadline.test.ts', deadlineLine());
    writeFixture(root, 'tests/unit/elapsed.test.ts', elapsedLine());
    writeFixture(root, 'tests/unit/excluded.test.ts', excludedTimestampLine());
    writeFixture(root, 'tests/unit/resolve-timer.test.ts', expiryTimerLine("resolve('timeout')", '300'));
    writeFixture(root, 'tests/unit/abort-timer.test.ts', expiryTimerLine('guard.abort()', 'GUARD_MS'));
    writeFixture(root, 'tests/unit/poll.test.ts', expectPollLine());

    const { output } = run(root);

    expect(output).toContain('tests/unit/deadline.test.ts has 1 wall-clock wait(s)');
    expect(output).toContain('tests/unit/elapsed.test.ts has 1 wall-clock wait(s)');
    expect(output).not.toContain('tests/unit/excluded.test.ts');
    expect(output).toContain('tests/unit/resolve-timer.test.ts has 1 wall-clock wait(s)');
    expect(output).toContain('tests/unit/abort-timer.test.ts has 1 wall-clock wait(s)');
    expect(output).toContain('tests/unit/poll.test.ts has 1 wall-clock wait(s)');
  });

  it('ignores a match under src/dashboard/frontend and a *.slow.test.ts file', () => {
    const root = makeTempWorkspace();
    installScript(root);
    writeFixture(root, 'src/dashboard/frontend/src/x.test.ts', waitForLines(1));
    writeFixture(root, 'tests/unit/b.slow.test.ts', waitForLines(1));

    const { ok, output } = run(root);

    expect(ok).toBe(true);
    expect(output).toContain('✓ test wall-clock guard passed');
  });

  it('--regen writes the header comment lines and sorted rows', () => {
    const root = makeTempWorkspace();
    installScript(root);
    writeFixture(root, 'tests/unit/z.test.ts', waitForLines(1));
    writeFixture(root, 'tests/unit/a.test.ts', waitForLines(2));

    const { ok } = run(root, ['--regen']);

    expect(ok).toBe(true);
    const baseline = readBaselineFixture(root);
    const lines = baseline.trimEnd().split('\n');
    expect(lines[0]).toBe('# Wall-clock wait ratchet (PAN-6580). Rows: <count> <path>.');
    expect(lines[1]).toBe('# Lower with: node scripts/lint-test-wall-clock.mjs --update');
    expect(lines.slice(2)).toEqual(['2 tests/unit/a.test.ts', '1 tests/unit/z.test.ts']);
  });

  it('preserves # Burn-down: lines across --update and --regen (CodeRabbit)', () => {
    const root = makeTempWorkspace();
    installScript(root);
    const burnDown = '# Burn-down: https://github.com/eltmon/overdeck/issues/1 (tests/unit/)';
    writeFixture(root, 'tests/unit/shrunk.test.ts', waitForLines(1));
    writeBaselineFixture(root, [[2, 'tests/unit/shrunk.test.ts']]);
    writeFileSync(
      join(root, 'scripts', 'test-wall-clock-baseline.txt'),
      `${readBaselineFixture(root).trimEnd()}\n${burnDown}\n`,
    );

    const update = run(root, ['--update']);
    expect(update.ok).toBe(true);
    expect(readBaselineFixture(root)).toContain(burnDown);

    const regen = run(root, ['--regen']);
    expect(regen.ok).toBe(true);
    expect(readBaselineFixture(root)).toContain(burnDown);
  });
});
