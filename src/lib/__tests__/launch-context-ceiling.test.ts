/**
 * PAN-7457: what Overdeck itself adds to a pipeline agent's first request stays under a ceiling.
 *
 * The home is empty, so the test measures only what Overdeck ships (the role prompt, the bundled
 * rules and the tools block), never the memory facts, machine context or briefing of its owner.
 * The numbers are the `estimatedTokens` that a launch records in `context-receipt.json`.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { roleAgentDefinitionPath, roleSystemPromptInjection } from '../agents/runtime-command.js';
import { materializeSharedManagedLaunchContext } from '../context-layers/materialize.js';
import { generateLauncherScript } from '../launcher-generator.js';
import { packageRoot } from '../paths.js';
import { CORE_SKILLS } from '../skill-overrides/resolve.js';
import { ROLE_SKILLS, type PipelineRole } from '../skill-overrides/role-profile.js';

/** The measured size, rounded up to the next 500, plus 500. */
const CEILINGS: Record<PipelineRole, number> = {
  work: 16_000,
  plan: 15_000,
  review: 15_000,
  test: 13_500,
  worker: 12_000,
  sequencer: 14_000,
};
const ROLES = Object.keys(CEILINGS) as PipelineRole[];

interface ReceiptSource { path: string; estimatedTokens: number }

function assertUnderCeiling(role: PipelineRole, sources: readonly ReceiptSource[], ceiling: number): void {
  const total = sources.reduce((sum, source) => sum + source.estimatedTokens, 0);
  if (total <= ceiling) return;
  const largest = [...sources].sort((a, b) => b.estimatedTokens - a.estimatedTokens)[0]!;
  throw new Error(
    `Role ${role} starts with ${total} tokens from Overdeck, over its ceiling of ${ceiling}. `
    + `The largest source is ${largest.path} (${largest.estimatedTokens} tokens). `
    + 'Shorten the text, or raise the ceiling in this file and give the reason in the pull request.',
  );
}

let root: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'launch-ceiling-'));
  for (const key of ['HOME', 'OVERDECK_HOME']) saved[key] = process.env[key];
  process.env.HOME = join(root, 'home');
  process.env.OVERDECK_HOME = join(root, 'home', '.overdeck');
  mkdirSync(process.env.OVERDECK_HOME, { recursive: true });
  mkdirSync(join(root, 'workspace'));
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

/** Generates the role's launcher and runs only the line that writes its receipt. */
function receiptSources(role: PipelineRole): ReceiptSource[] {
  const workspace = join(root, 'workspace');
  const agentId = `agent-ceiling-${role}`;
  const script = generateLauncherScript({
    role,
    workingDir: workspace,
    baseCommand: `claude${roleSystemPromptInjection(roleAgentDefinitionPath(role))}`,
    appendSystemPromptFiles: [materializeSharedManagedLaunchContext(workspace, 'claude-code', { overdeckMcp: true })],
    overdeckEnv: { agentId },
  });
  const line = script.split('\n').find(candidate => candidate.includes('context-receipt.json'));
  expect(line).toBeDefined();
  execFileSync('bash', ['-c', line!]);
  const receipt = join(process.env.OVERDECK_HOME!, 'agents', agentId, 'context-receipt.json');
  return (JSON.parse(readFileSync(receipt, 'utf8')) as { sources: ReceiptSource[] }).sources;
}

describe('launch context ceiling per role (PAN-7457)', () => {
  it.each(ROLES)('keeps what Overdeck adds to %s under its ceiling, from an empty home', (role) => {
    const sources = receiptSources(role);
    expect(sources.map(source => source.path)).toEqual([
      join(process.env.OVERDECK_HOME!, 'role-prompts', `${role}.md`),
      expect.stringContaining(join(process.env.OVERDECK_HOME!, 'context', 'launch')),
    ]);
    const text = sources.map(source => readFileSync(source.path, 'utf8')).join('\n');
    for (const heading of ['## Project memory', '## Operator memory', '## Machine memory', '## Machine context']) {
      expect(text).not.toMatch(new RegExp(`^${heading}$`, 'm'));
    }
    assertUnderCeiling(role, sources, CEILINGS[role]);
  });

  it('names the role, the total, the ceiling and the largest source when a role is over', () => {
    const sources = [{ path: '/roles/work.md', estimatedTokens: 400 }, { path: '/rules.md', estimatedTokens: 900 }];
    expect(() => assertUnderCeiling('work', sources, 1300)).not.toThrow();
    expect(() => assertUnderCeiling('work', sources, 1000)).toThrow(
      'Role work starts with 1300 tokens from Overdeck, over its ceiling of 1000. '
      + 'The largest source is /rules.md (900 tokens). '
      + 'Shorten the text, or raise the ceiling in this file and give the reason in the pull request.',
    );
  });

  it('lists only skills that Overdeck ships', () => {
    const names = [...CORE_SKILLS, ...Object.values(ROLE_SKILLS).flat()];
    const missing = names.filter(name => !['skills', 'dev-skills'].some(
      dir => existsSync(join(packageRoot, 'sync-sources', dir, name, 'SKILL.md')),
    ));
    expect(missing).toEqual([]);
  });
});
