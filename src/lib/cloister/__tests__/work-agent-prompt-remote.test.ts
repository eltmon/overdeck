/**
 * PAN-4734 (FR-15): the REMOTE block names the agent's workspace path for the
 * workspace, continue file, spec and draft, while the REMOTE_DONE sentinel
 * stays at /workspace/.pan/REMOTE_DONE.
 */
import { describe, expect, it } from 'vitest';

import { buildWorkAgentPrompt } from '../work-agent-prompt.js';

async function remotePrompt(workspacePath: string): Promise<string> {
  return buildWorkAgentPrompt({ issueId: 'PAN-1', env: 'REMOTE', workspacePath, skipDynamicContext: true });
}

describe('REMOTE work prompt workspace path', () => {
  it('names a linked agent\'s VM worktree and keeps the sentinel under /workspace', async () => {
    const text = await remotePrompt('/workspace/overdeck/workspaces/feature-pan-1');

    expect(text).toContain('Your workspace is at /workspace/overdeck/workspaces/feature-pan-1 ');
    expect(text).toContain('`/workspace/overdeck/workspaces/feature-pan-1/.overdeck/continue.json`');
    expect(text).toContain('`/workspace/overdeck/workspaces/feature-pan-1/.pan/specs/');
    expect(text).toContain('- `/workspace/overdeck/workspaces/feature-pan-1/.pan/drafts/<ISSUE-ID>.md` — PRD draft (markdown narrative), if planning produced one');
    expect(text).toContain('touch /workspace/.pan/REMOTE_DONE');
  });

  it('names /workspace for a legacy remote agent', async () => {
    const text = await remotePrompt('/workspace');

    expect(text).toContain('Your workspace is at /workspace ');
    expect(text).toContain('`/workspace/.overdeck/continue.json`');
    expect(text).toContain('touch /workspace/.pan/REMOTE_DONE');
  });

  it('tells a remote agent to signal REMOTE_DONE and never to run pan done (PAN-4734 live check)', async () => {
    const text = await remotePrompt('/workspace/overdeck/workspaces/feature-pan-1');

    expect(text).toContain('Never run `pan done`, `pan review request` or `/rebase-and-submit`.');
    expect(text).toContain('NEVER stop working without creating `/workspace/.pan/REMOTE_DONE`');
    expect(text).not.toContain('you MUST call `pan done PAN-1 -c "summary"` as your final action');
    expect(text).not.toContain('pan done PAN-1 -c "Work already complete from previous session"');
  });

  // PAN-7334: an item's Action points into the PRD, so a local agent is told where it is.
  it('names the PRD path in the files a local agent reads first', async () => {
    const text = await buildWorkAgentPrompt({ issueId: 'PAN-1', env: 'LOCAL', workspacePath: '/tmp/ws', skipDynamicContext: true });
    const contextFiles = text.split('## IMPORTANT: Read Context Files First')[1]!.split('## Playwright Isolation')[0]!;

    expect(contextFiles).toContain('/tmp/ws/.pan/drafts/pan-1.md');
    expect(contextFiles).toContain('PAN-1.md');
    expect(contextFiles).toContain("An item's Action names a work item in it");
  });

  it('keeps the pan done mandate for a local agent', async () => {
    const text = await buildWorkAgentPrompt({ issueId: 'PAN-1', env: 'LOCAL', workspacePath: '/tmp/ws', skipDynamicContext: true });

    expect(text).toContain('you MUST call `pan done PAN-1 -c "summary"` as your final action');
    expect(text).not.toContain('NEVER stop working without creating `/workspace/.pan/REMOTE_DONE`');
  });
});
