/** PAN-7863: `pan scope show` prints the expected behaviors of a promoted plan. */
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

vi.mock('../../../../src/cli/exit.js', () => ({ exitCli: vi.fn(async () => undefined) }));

const { registerScopeCommands } = await import('../../../../src/cli/commands/scope.js');

let dir: string;
let lines: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'scope-show-behaviors-'));
  lines = [];
  vi.spyOn(console, 'log').mockImplementation((line = '') => { lines.push(String(line)); });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

async function show(expectedBehaviors?: unknown[]): Promise<string> {
  mkdirSync(join(dir, '.pan', 'specs'), { recursive: true });
  writeFileSync(join(dir, '.pan', 'specs', '2026-12-28-PAN-9999-plan.xbrief.json'), JSON.stringify({
    xBRIEFInfo: { version: '0.8', created: '2026-12-28T00:00:00Z' },
    status: 'proposed',
    plan: {
      id: 'pan-9999',
      title: 'Plan',
      status: 'proposed',
      metadata: expectedBehaviors ? { expectedBehaviors } : {},
      items: [{ id: 'intake', title: 'Start runs', status: 'pending', items: [] }],
      edges: [],
    },
  }));
  const program = new Command().exitOverride();
  registerScopeCommands(program);
  await program.parseAsync(['node', 'pan', 'scope', 'show', 'PAN-9999', '--project', dir]);
  return lines.join('\n');
}

describe('pan scope show expected behaviors', () => {
  it('prints owner, reason and open entries', async () => {
    const entry = { expected: 'A result', basis: 'inferred', source: { type: 'request', quote: 'the words' }, foundBy: 'critic' };
    const text = await show([
      { ...entry, id: 'linked', decision: { type: 'covered', item: 'intake' } },
      { ...entry, id: 'left-out', decision: { type: 'excluded', reason: 'Not now' } },
      { ...entry, id: 'open-risk' },
    ]);
    expect(text).toContain('Expected behavior: 3 (1 covered, 1 excluded, 1 open)');
    expect(text).toContain('owner: intake (Start runs)');
    expect(text).toContain('excluded: Not now');
    expect(text).toContain('! open-risk: A result');
  });

  it('prints no list for a plan without the field', async () => {
    expect(await show()).not.toContain('Expected behavior');
  });
});
