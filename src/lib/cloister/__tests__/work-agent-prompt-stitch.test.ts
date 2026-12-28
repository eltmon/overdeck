/** PAN-7837: an issue with Stitch designs points the agent at the pack skill, with the bundled skill as fallback. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../deft/issue-pipeline.js', () => ({ isDeftPipelineIssue: async () => false }));

import { buildWorkAgentPrompt } from '../work-agent-prompt.js';

let root: string;
let workspacePath: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'work-prompt-stitch-')));
  workspacePath = join(root, 'workspaces', 'feature-pan-7');
  mkdirSync(join(workspacePath, '.pan', 'drafts'), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('work prompt with Stitch designs', () => {
  it('names /stitch:react-components and falls back to /stitch-setup', async () => {
    writeFileSync(join(workspacePath, '.pan', 'drafts', 'PAN-7.md'), '# PAN-7\n\n## UI Designs\n\n- **Project ID:** 123\n');
    const text = await buildWorkAgentPrompt({ issueId: 'PAN-7', env: 'LOCAL', workspacePath, projectRoot: root });
    expect(text).toContain('- **Project ID:** 123');
    expect(text).toContain('Use `/stitch:react-components` with the Project/Screen IDs above; when it is not loaded, start with `/stitch-setup`');
    expect(text).not.toContain('/stitch-react-components');
  });
});
