/**
 * PAN-6316: transcript resolution must never create an agent directory just
 * by logging a failed lookup. The default logger, `logAgentLifecycle`,
 * mkdirs `agents/<id>/`; a read path (opening an issue drawer, listing
 * agents) for an id that never ran must leave no folder behind, while a read
 * path for an id whose folder already exists still gets its failure logged.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resolveJsonlPath } from '../../../../src/lib/agents/transcript-resolver.js';

let root: string;
let overdeckHome: string;
let workspace: string;
let claudeProjectsDir: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'transcript-no-phantom-dir-'));
  overdeckHome = join(root, '.overdeck');
  workspace = join(root, 'workspace');
  claudeProjectsDir = join(root, 'empty-claude-projects');
  mkdirSync(overdeckHome, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(claudeProjectsDir, { recursive: true });
  saved.OVERDECK_HOME = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = overdeckHome;
});

afterEach(() => {
  if (saved.OVERDECK_HOME === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = saved.OVERDECK_HOME;
  rmSync(root, { recursive: true, force: true });
});

describe('transcript resolution never creates a phantom agent directory (PAN-6316)', () => {
  it('returns null for an id with no agent folder, and creates none', async () => {
    const agentId = 'agent-pan-6316a-test';
    const agentDir = join(overdeckHome, 'agents', agentId);

    const resolved = await resolveJsonlPath(agentId, workspace, { claudeProjectsDirOverride: claudeProjectsDir });

    expect(resolved).toBeNull();
    expect(existsSync(agentDir)).toBe(false);
  });

  it('logs the failure to lifecycle.log when the agent folder already exists', async () => {
    const agentId = 'agent-pan-6316b-test';
    const agentDir = join(overdeckHome, 'agents', agentId);
    mkdirSync(agentDir, { recursive: true });

    const resolved = await resolveJsonlPath(agentId, workspace, { claudeProjectsDirOverride: claudeProjectsDir });

    expect(resolved).toBeNull();
    const lifecycleLog = readFileSync(join(agentDir, 'lifecycle.log'), 'utf8');
    expect(lifecycleLog).toContain('transcript resolution: failed');
  });
});
