import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT_PATH = fileURLToPath(new URL('../../../scripts/lint-test-turn-count.mjs', import.meta.url));

// Built from pieces so this test file's own source never contains a literal
// pattern the script under test would match when it scans this very file.
const NOW_CALL = 'now' + '()';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeTempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'lint-test-turn-count-'));
  roots.push(root);
  return root;
}

function writeFixture(root: string, path: string, content: string): void {
  const filePath = join(root, path);
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, content);
}

function run(root: string): { ok: boolean; output: string } {
  const result = spawnSync(process.execPath, [SCRIPT_PATH, '--root', root], { encoding: 'utf-8' });
  return { ok: result.status === 0, output: [result.stdout, result.stderr].join('\n') };
}

const UNTIL_FIXTURE = `
/** Yields event-loop turns until \`predicate\` holds; the route reads files before it sends a frame. */
async function until(predicate: () => boolean): Promise<void> {
  for (let turn = 0; turn < 200 && !predicate(); turn += 1) await new Promise((resolve) => setImmediate(resolve));
  if (!predicate()) throw new Error('condition never held');
}
`;

const PAN_6934_FIXTURE = `
async function waitUntilDone(): Promise<void> {
  let done = false;
  for (let step = 0; step < 2_000 && !done; step += 1) {
    await vi.advanceTimersByTimeAsync(100);
    await new Promise((resolve) => setImmediate(resolve));
  }
}
`;

const EARLY_RETURN_FIXTURE = `
async function settled(poll: () => Promise<string>) {
  for (let turn = 0; turn < 1000; turn += 1) {
    const status = await poll();
    if (status !== 'running') return status;
    await new Promise((resolve) => setImmediate(resolve));
  }
}
`;

const COUNTED_WHILE_FIXTURE = `
async function wait(done: () => boolean): Promise<void> {
  let tries = 0;
  while (!done() && tries++ < 50) await new Promise((resolve) => setImmediate(resolve));
}
`;

const TEAM_ACCESS_MATRIX_FIXTURE = `
async function readFrames(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  let ended = false;
  for (let i = 0; i < 10 && !ended; i += 1) {
    const next = await reader.read();
    if (next.done) ended = true;
    else expect(new TextDecoder().decode(next.value)).not.toContain('event:');
  }
  expect(ended).toBe(true);
}
`;

function deadlineFixture(): string {
  return `
async function waitForDeadline(done: boolean, deadline: number): Promise<void> {
  while (!done && Date.${NOW_CALL} < deadline) await new Promise((r) => setImmediate(r));
}
`;
}

const PLAIN_FLUSH_FIXTURE = `
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}
`;

const INFINITE_LOOP_FIXTURE = `
async function waitForever(ok: () => boolean): Promise<void> {
  for (;;) {
    if (ok()) return;
    await new Promise((r) => setImmediate(r));
  }
}
`;

function helperYieldFixture(callExpression: string): string {
  return `
async function waitForReady(ready: () => boolean): Promise<void> {
  for (let i = 0; i < 50 && !ready(); i++) await ${callExpression};
}
`;
}

describe('lint-test-turn-count.mjs', () => {
  it('flags the old anywhere-integrations until() helper', () => {
    const root = makeTempRoot();
    writeFixture(root, 'src/x/__tests__/a.test.ts', UNTIL_FIXTURE);

    const { ok, output } = run(root);

    expect(ok).toBe(false);
    expect(output).toContain('src/x/__tests__/a.test.ts:');
    expect(output).toContain('eventually()');
  });

  it('flags the old PAN-6934 fake-clock loop', () => {
    const root = makeTempRoot();
    writeFixture(root, 'tests/unit/b.test.ts', PAN_6934_FIXTURE);

    const { ok } = run(root);

    expect(ok).toBe(false);
  });

  it('flags an early-return loop and a counted while loop', () => {
    const root = makeTempRoot();
    writeFixture(root, 'tests/unit/early-return.test.ts', EARLY_RETURN_FIXTURE);
    writeFixture(root, 'tests/unit/counted-while.test.ts', COUNTED_WHILE_FIXTURE);

    const { ok, output } = run(root);

    expect(ok).toBe(false);
    expect(output).toContain('tests/unit/early-return.test.ts:');
    expect(output).toContain('tests/unit/counted-while.test.ts:');
  });

  it('passes progress loops, deadline loops, plain flushes and for(;;)', () => {
    const root = makeTempRoot();
    writeFixture(root, 'tests/unit/progress.test.ts', TEAM_ACCESS_MATRIX_FIXTURE);
    writeFixture(root, 'tests/unit/deadline.test.ts', deadlineFixture());
    writeFixture(root, 'tests/unit/flush.test.ts', PLAIN_FLUSH_FIXTURE);
    writeFixture(root, 'tests/unit/infinite.test.ts', INFINITE_LOOP_FIXTURE);

    const { ok, output } = run(root);

    expect(ok).toBe(true);
    expect(output).toContain('✓ test turn-count guard passed');
  });

  it('honors a marker with a reason and refuses an empty one', () => {
    const marked = makeTempRoot();
    writeFixture(marked, 'src/x/__tests__/a.test.ts', UNTIL_FIXTURE.replace('  for (let turn', '  // turn-count-ok: fake clock only\n  for (let turn'));
    const markedResult = run(marked);
    expect(markedResult.ok).toBe(true);
    expect(markedResult.output).toContain('✓ test turn-count guard passed');

    const unmarked = makeTempRoot();
    writeFixture(unmarked, 'src/x/__tests__/a.test.ts', UNTIL_FIXTURE.replace('  for (let turn', '  // turn-count-ok:\n  for (let turn'));
    const unmarkedResult = run(unmarked);
    expect(unmarkedResult.ok).toBe(false);
  });

  it('flags a counted loop that yields through a helper', () => {
    const root = makeTempRoot();
    writeFixture(root, 'tests/unit/sleep.test.ts', helperYieldFixture('sleep(5)'));
    writeFixture(root, 'tests/unit/tick.test.ts', helperYieldFixture('tick()'));
    writeFixture(root, 'tests/unit/real-pause.test.ts', helperYieldFixture('realPause(5)'));

    const { ok, output } = run(root);

    expect(ok).toBe(false);
    expect(output).toContain('tests/unit/sleep.test.ts:');
    expect(output).toContain('tests/unit/tick.test.ts:');
    expect(output).toContain('tests/unit/real-pause.test.ts:');
  });

  it('flags a counted loop that yields through Promise.resolve in any spelling', () => {
    const root = makeTempRoot();
    writeFixture(root, 'tests/unit/generic-resolve.test.ts', helperYieldFixture('Promise.resolve<void>()'));
    writeFixture(root, 'tests/unit/spaced-resolve.test.ts', helperYieldFixture('Promise.resolve ()'));

    const { ok, output } = run(root);

    expect(ok).toBe(false);
    expect(output).toContain('tests/unit/generic-resolve.test.ts:');
    expect(output).toContain('tests/unit/spaced-resolve.test.ts:');
  });

  it('ignores slow tests, the frontend and non-test sources', () => {
    const root = makeTempRoot();
    writeFixture(root, 'src/x/__tests__/a.slow.test.ts', UNTIL_FIXTURE);
    writeFixture(root, 'src/dashboard/frontend/src/__tests__/f.test.ts', UNTIL_FIXTURE);
    writeFixture(root, 'src/lib/plain.ts', UNTIL_FIXTURE);

    const { ok, output } = run(root);

    expect(ok).toBe(true);
    expect(output).toContain('✓ test turn-count guard passed');
  });
});
