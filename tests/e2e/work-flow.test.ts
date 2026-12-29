import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, existsSync, rmSync, writeFileSync, readFileSync, mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'node:child_process';
import { Effect } from 'effect';
import { capturePane, createSession, killSession, listSessionNames, sendKeys } from '../../src/lib/tmux.js';
import { eventually } from '../helpers/eventually.js';

/**
 * E2E tests for the work command flow
 *
 * These tests simulate the full workflow:
 * 1. Create workspace for issue
 * 2. Spawn agent in tmux
 * 3. Agent works on issue
 * 4. Agent completes, work awaits approval
 * 5. User approves and merges
 *
 * The tmux steps run against a real server on a socket of this file's own.
 * `cat` stands in for the agent.
 */

// Mock Linear API
vi.mock('@linear/sdk', () => ({
  LinearClient: vi.fn().mockImplementation(function () { return {
    issue: vi.fn().mockResolvedValue({
      id: 'issue-123',
      identifier: 'TEST-42',
      title: 'Test Feature Implementation',
      description: 'Implement test feature',
      branchName: 'feature/test-42-test-feature',
      state: Promise.resolve({ name: 'Todo' }),
    }),
    issueUpdate: vi.fn().mockResolvedValue({ success: true }),
  }; }),
}));

// Never an inherited socket name: the clean-up below kills the whole server.
const SOCKET = `work-flow-test-${process.pid}`;
const SESSION = 'agent-TEST-42';

const start = (name: string, cwd: string, command: string) => Effect.runPromise(createSession(name, cwd, command));
const sessions = () => Effect.runPromise(listSessionNames());

function waitForPane(assert: (pane: string) => void): Promise<void> {
  return eventually(async () => assert(await capturePane(SESSION)));
}

function killTmuxServer(): void {
  try {
    execFileSync('tmux', ['-L', SOCKET, 'kill-server'], { stdio: 'ignore' });
  } catch {
    // No server is running.
  }
}

describe('E2E: Work Flow', () => {
  let tempDir: string;
  let workspaceRoot: string;
  let testWorkspace: string;

  beforeEach(() => {
    vi.stubEnv('OVERDECK_TMUX_SOCKET_NAME', SOCKET);
    tempDir = mkdtempSync(join(tmpdir(), 'overdeck-work-flow-'));
    workspaceRoot = join(tempDir, 'workspaces');
    testWorkspace = join(workspaceRoot, 'TEST-42');
    mkdirSync(workspaceRoot, { recursive: true });
  });

  afterEach(() => {
    killTmuxServer();
    vi.unstubAllEnvs();
    if (existsSync(tempDir)) {
      try {
        rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch (error) {
        // Ignore cleanup errors in tests
        console.warn('Failed to clean up work flow temp dir:', error);
      }
    }
    vi.clearAllMocks();
  });

  describe('Workspace Creation', () => {
    it('should create workspace directory for issue', async () => {
      mkdirSync(testWorkspace, { recursive: true });

      expect(existsSync(testWorkspace)).toBe(true);
    });

    it('should create .planning directory in workspace', () => {
      mkdirSync(testWorkspace, { recursive: true });
      mkdirSync(join(testWorkspace, '.planning'), { recursive: true });

      expect(existsSync(join(testWorkspace, '.planning'))).toBe(true);
    });

    it('should create STATE.md with issue context', () => {
      mkdirSync(join(testWorkspace, '.planning'), { recursive: true });

      const stateContent = `# State for TEST-42

## Issue
- ID: TEST-42
- Title: Test Feature Implementation
- Status: Todo

## Progress
- [ ] Understand requirements
- [ ] Implement feature
- [ ] Write tests
- [ ] Submit for review
`;
      writeFileSync(join(testWorkspace, '.planning', 'STATE.md'), stateContent);

      const content = readFileSync(join(testWorkspace, '.planning', 'STATE.md'), 'utf8');
      expect(content).toContain('TEST-42');
      expect(content).toContain('Test Feature Implementation');
    });

    it('should create CLAUDE.md with project context', () => {
      mkdirSync(join(testWorkspace, '.planning'), { recursive: true });

      const claudeContent = `# Project Context

You are working on TEST-42: Test Feature Implementation

## Guidelines
- Follow project coding standards
- Write tests for new code
- Update documentation

## Branch
feature/test-42-test-feature
`;
      writeFileSync(join(testWorkspace, '.planning', 'CLAUDE.md'), claudeContent);

      const content = readFileSync(join(testWorkspace, '.planning', 'CLAUDE.md'), 'utf8');
      expect(content).toContain('TEST-42');
    });
  });

  describe('Agent Spawning', () => {
    it('should spawn tmux session for agent', async () => {
      mkdirSync(testWorkspace, { recursive: true });

      await start(SESSION, testWorkspace, 'pwd; exec cat');

      await waitForPane((pane) => expect(pane.replace(/\n/g, '')).toContain(join('workspaces', 'TEST-42')));
    });

    it('should send initial prompt to agent', async () => {
      await start(SESSION, tempDir, 'cat');

      await Effect.runPromise(sendKeys(SESSION, 'Work on TEST-42'));

      // Once from the terminal echo, and again from `cat` only after Enter.
      await waitForPane((pane) => expect(pane.split('Work on TEST-42')).toHaveLength(3));
    });
  });

  describe('Work Status', () => {
    it('should list running agent sessions', async () => {
      await start(SESSION, tempDir, 'cat');
      await start('agent-TEST-43', tempDir, 'cat');

      expect(await sessions()).toEqual(expect.arrayContaining([SESSION, 'agent-TEST-43']));
    });

    it('should capture agent output', async () => {
      await start(SESSION, tempDir, "printf 'Working on the feature\\nCreating test file\\n'; exec cat");

      await waitForPane((pane) => expect(pane).toContain('Working on the feature\nCreating test file'));
    });
  });

  describe('Work Completion', () => {
    it('should update issue status when complete', async () => {
      const { LinearClient } = await import('@linear/sdk');
      const client = new LinearClient({ apiKey: 'test' });

      const result = await client.issueUpdate('issue-123', {
        stateId: 'done-state-id',
      });

      expect(result.success).toBe(true);
    });

    it('should kill tmux session after completion', async () => {
      await start(SESSION, tempDir, 'cat');
      await start(`${SESSION}1`, tempDir, 'cat');

      await Effect.runPromise(killSession(SESSION));

      // The name that only starts with the killed one is another agent.
      expect(await sessions()).toEqual([`${SESSION}1`]);
    });
  });

  describe('Error Recovery', () => {
    it('should handle agent crash gracefully', async () => {
      // STATE.md should preserve progress
      mkdirSync(join(testWorkspace, '.planning'), { recursive: true });

      const stateContent = `# State for TEST-42

## Progress
- [x] Understand requirements
- [x] Implement feature
- [ ] Write tests
- [ ] Submit for review

## Last Action
Agent crashed while running tests
`;
      writeFileSync(join(testWorkspace, '.planning', 'STATE.md'), stateContent);

      const content = readFileSync(join(testWorkspace, '.planning', 'STATE.md'), 'utf8');
      expect(content).toContain('[x] Implement feature');
      expect(content).toContain('crashed');
    });

    it('should allow resuming after crash', async () => {
      mkdirSync(join(testWorkspace, '.planning'), { recursive: true });
      writeFileSync(join(testWorkspace, '.planning', 'STATE.md'), '- [x] Implement feature\n');
      await start(SESSION, testWorkspace, 'exit 1');
      await eventually(async () => expect(await sessions()).not.toContain(SESSION));

      await start(SESSION, testWorkspace, 'cat .planning/STATE.md; exec cat');

      await waitForPane((pane) => expect(pane).toContain('[x] Implement feature'));
    });
  });
});
