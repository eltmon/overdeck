/**
 * PAN-7326: on the small path the work prompt tells the agent to plan the issue
 * first, for as long as the workspace holds the provisional spec.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../deft/issue-pipeline.js', () => ({ isDeftPipelineIssue: async () => false }));

import { buildWorkAgentPrompt } from '../work-agent-prompt.js';
import { withinInlineLimit } from '../../planning/inline-plan.js';
import { writeAutoStartXBrief } from '../../xbrief/auto-synthesize.js';
import { parseXBriefDocument } from '../../xbrief/io.js';
import { lintPlanQuality } from '../../xbrief/quality-lint.js';

const HEADING = '## FIRST: plan this issue yourself, then build it (small path)';
let root: string;
let workspacePath: string;

const prompt = (env: 'LOCAL' | 'REMOTE' = 'LOCAL') =>
  buildWorkAgentPrompt({ issueId: 'PAN-7', env, workspacePath, skipDynamicContext: true });
const provisional = (inline: boolean) =>
  Effect.runPromise(writeAutoStartXBrief(workspacePath, { issueId: 'PAN-7', title: 'Fix it' }, { inline }));

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'work-prompt-inline-')));
  workspacePath = join(root, 'workspaces', 'feature-pan-7');
  mkdirSync(workspacePath, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('work prompt on the small path (PAN-7326)', () => {
  it('tells the agent to plan first, before "Your Task" (ac1)', async () => {
    await provisional(true);
    const text = await prompt();
    expect(text).toContain(HEADING);
    expect(text.indexOf(HEADING)).toBeLessThan(text.indexOf('## Your Task'));
    expect(text).toContain('write `.pan/drafts/PAN-7.md`');
  });

  it('has the same text as without a small path once the plan is finalized (ac2)', async () => {
    const before = await prompt();
    const { specPath, document } = await provisional(true);
    const withBlock = await prompt();
    writeFileSync(specPath, JSON.stringify({ ...document, status: 'active', plan: { ...document.plan, tags: [], status: 'running' } }));
    const after = await prompt();
    expect(after).toBe(before);
    expect(after).not.toContain(HEADING);
    const start = withBlock.indexOf(HEADING);
    const end = withBlock.indexOf('## Your Task');
    expect(withBlock.slice(0, start) + withBlock.slice(end)).toBe(before);
  });

  it('shows no block for a --plan skip spec', async () => {
    await provisional(false);
    expect(await prompt()).not.toContain(HEADING);
  });

  it('prints an example plan that passes the quality lint and the limit (ac3)', async () => {
    await provisional(true);
    const text = await prompt();
    const json = /```json\n([\s\S]*?)\n```/.exec(text.slice(text.indexOf(HEADING)))?.[1];
    const doc = parseXBriefDocument(json ?? '', 'the prompt example');
    expect(doc.plan.id).toBe('pan-7');
    expect(lintPlanQuality(doc, { issueId: 'PAN-7' })).toEqual([]);
    expect(withinInlineLimit(doc)).toBe(true);
  });

  it('shows no block to a remote agent (ac4)', async () => {
    await provisional(true);
    const text = await prompt('REMOTE');
    expect(text).not.toContain(HEADING);
    expect(text).toContain('## Your Task');
  });
});
