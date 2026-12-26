/**
 * Tests for jsonl-parser.ts
 *
 * Tests for:
 * - getActiveSessionModel() - Extracts full model ID from session files
 * - parseClaudeSession() - Parses session usage with multi-model cost calculation
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, utimesSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';
import * as fs from 'fs';
import {
  getActiveSessionModel,
  getAllSessionFiles,
  getSessionFiles,
  normalizeModelName,
  parseClaudeSession,
} from '../../../src/lib/cost-parsers/jsonl-parser.js';

const CLAUDE_FIXTURE_DIR = join(__dirname, '../../../src/lib/cost-parsers/__tests__/fixtures/claude');

describe('getActiveSessionModel', () => {
  let tempHome: string;
  let originalClaudeProjectsDir: string | undefined;

  beforeEach(() => {
    // Create temp directory for test
    tempHome = mkdtempSync(join(tmpdir(), 'pan-test-jsonl-'));
    originalClaudeProjectsDir = process.env.CLAUDE_PROJECTS_DIR;
    process.env.CLAUDE_PROJECTS_DIR = join(tempHome, '.claude', 'projects');
  });

  afterEach(() => {
    if (originalClaudeProjectsDir === undefined) {
      delete process.env.CLAUDE_PROJECTS_DIR;
    } else {
      process.env.CLAUDE_PROJECTS_DIR = originalClaudeProjectsDir;
    }
    // Clean up temp directory
    rmSync(tempHome, { recursive: true, force: true });
  });

  function claudeProjectDirFor(testWorkspacePath: string): string {
    return join(process.env.CLAUDE_PROJECTS_DIR!, testWorkspacePath.replace(/\//g, '-'));
  }

  it('should return null for workspace with no session files', () => {
    // Use a workspace path that definitely doesn't exist
    const nonExistentWorkspace = '/tmp/nonexistent-workspace-12345';
    const result = getActiveSessionModel(nonExistentWorkspace);
    expect(result).toBeNull();
  });

  it('should return null for invalid workspace path', () => {
    const invalidPath = '';
    const result = getActiveSessionModel(invalidPath);
    expect(result).toBeNull();
  });

  it('should return model ID from valid session file', () => {
    // Create a unique test workspace path
    const testWorkspacePath = join(tempHome, 'test-workspace');

    // Convert to Claude project dir name format (keeps leading dash)
    // e.g., /tmp/pan-test/test-workspace -> -tmp-pan-test-test-workspace
    const claudeProjectDir = claudeProjectDirFor(testWorkspacePath);

    // Create the directory
    mkdirSync(claudeProjectDir, { recursive: true });

    // Create a valid session file with model ID
    const sessionFile = join(claudeProjectDir, 'test-session.jsonl');
    const sessionContent = JSON.stringify({
      sessionId: 'test-session',
      timestamp: new Date().toISOString(),
      message: {
        id: 'msg-1',
        role: 'assistant',
        model: 'claude-sonnet-4-5-20250929',
        usage: {
          input_tokens: 100,
          output_tokens: 50
        }
      }
    });
    writeFileSync(sessionFile, sessionContent + '\n');

    try {
      const result = getActiveSessionModel(testWorkspacePath);
      expect(result).toBe('claude-sonnet-4-5-20250929');
    } finally {
      // Clean up
      rmSync(claudeProjectDir, { recursive: true, force: true });
    }
  });

  it('should return model ID from top-level model field', () => {
    // Test case where model is at top level, not in message object
    const testWorkspacePath = join(tempHome, 'test-workspace-2');
    const claudeProjectDir = claudeProjectDirFor(testWorkspacePath);

    mkdirSync(claudeProjectDir, { recursive: true });

    const sessionFile = join(claudeProjectDir, 'session2.jsonl');
    const sessionContent = JSON.stringify({
      sessionId: 'test-session-2',
      timestamp: new Date().toISOString(),
      model: 'claude-opus-4-6-20251101',
      usage: {
        input_tokens: 200,
        output_tokens: 100
      }
    });
    writeFileSync(sessionFile, sessionContent + '\n');

    try {
      const result = getActiveSessionModel(testWorkspacePath);
      expect(result).toBe('claude-opus-4-6-20251101');
    } finally {
      rmSync(claudeProjectDir, { recursive: true, force: true });
    }
  });

  it('should return null when session file has no model field', () => {
    const testWorkspacePath = join(tempHome, 'test-workspace-3');
    const claudeProjectDir = claudeProjectDirFor(testWorkspacePath);

    mkdirSync(claudeProjectDir, { recursive: true });

    const sessionFile = join(claudeProjectDir, 'session3.jsonl');
    const sessionContent = JSON.stringify({
      sessionId: 'test-session-3',
      timestamp: new Date().toISOString(),
      message: {
        id: 'msg-1',
        role: 'user'
        // No model field
      }
    });
    writeFileSync(sessionFile, sessionContent + '\n');

    try {
      const result = getActiveSessionModel(testWorkspacePath);
      expect(result).toBeNull();
    } finally {
      rmSync(claudeProjectDir, { recursive: true, force: true });
    }
  });

  it('should handle invalid JSON in session file gracefully', () => {
    const testWorkspacePath = join(tempHome, 'test-workspace-4');
    const claudeProjectDir = claudeProjectDirFor(testWorkspacePath);

    mkdirSync(claudeProjectDir, { recursive: true });

    const sessionFile = join(claudeProjectDir, 'session4.jsonl');
    // Write invalid JSON
    writeFileSync(sessionFile, 'not valid json\n');

    try {
      const result = getActiveSessionModel(testWorkspacePath);
      expect(result).toBeNull();
    } finally {
      rmSync(claudeProjectDir, { recursive: true, force: true });
    }
  });

  it('should use most recently modified session file', () => {
    const testWorkspacePath = join(tempHome, 'test-workspace-5');
    const claudeProjectDir = claudeProjectDirFor(testWorkspacePath);

    mkdirSync(claudeProjectDir, { recursive: true });

    // Create older session file
    const oldSessionFile = join(claudeProjectDir, 'old-session.jsonl');
    const oldContent = JSON.stringify({
      sessionId: 'old-session',
      model: 'claude-haiku-4-5-20250101'
    });
    writeFileSync(oldSessionFile, oldContent + '\n');

    const newSessionFile = join(claudeProjectDir, 'new-session.jsonl');
    const newContent = JSON.stringify({
      sessionId: 'new-session',
      model: 'claude-sonnet-4-5-20250929'
    });
    writeFileSync(newSessionFile, newContent + '\n');

    const oldTime = new Date('2025-01-01T00:00:00Z');
    const newTime = new Date('2025-01-01T00:00:01Z');
    utimesSync(oldSessionFile, oldTime, oldTime);
    utimesSync(newSessionFile, newTime, newTime);

    const result = getActiveSessionModel(testWorkspacePath);
    expect(result).toBe('claude-sonnet-4-5-20250929');
  });

  it('should search first 10 lines for model field', () => {
    const testWorkspacePath = join(tempHome, 'test-workspace-6');
    const claudeProjectDir = claudeProjectDirFor(testWorkspacePath);

    mkdirSync(claudeProjectDir, { recursive: true });

    const sessionFile = join(claudeProjectDir, 'session6.jsonl');

    // Create session file with model in 5th line
    let content = '';
    for (let i = 0; i < 4; i++) {
      content += JSON.stringify({ sessionId: 'test', message: { role: 'user' } }) + '\n';
    }
    // 5th line has the model
    content += JSON.stringify({
      sessionId: 'test',
      model: 'claude-opus-4-6-20251101'
    }) + '\n';

    writeFileSync(sessionFile, content);

    try {
      const result = getActiveSessionModel(testWorkspacePath);
      expect(result).toBe('claude-opus-4-6-20251101');
    } finally {
      rmSync(claudeProjectDir, { recursive: true, force: true });
    }
  });

  it('should handle special characters in workspace path', () => {
    // Test with path containing special characters that need escaping
    const testWorkspacePath = join(tempHome, 'test-workspace-special');
    const claudeProjectDir = claudeProjectDirFor(testWorkspacePath);

    mkdirSync(claudeProjectDir, { recursive: true });

    const sessionFile = join(claudeProjectDir, 'session.jsonl');
    const sessionContent = JSON.stringify({
      model: 'claude-sonnet-4-5-20250929'
    });
    writeFileSync(sessionFile, sessionContent + '\n');

    try {
      const result = getActiveSessionModel(testWorkspacePath);
      expect(result).toBe('claude-sonnet-4-5-20250929');
    } finally {
      rmSync(claudeProjectDir, { recursive: true, force: true });
    }
  });
});

describe('parseClaudeSession', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'pan-parse-test-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  /**
   * Helper to create a test session file with synthetic messages
   */
  function createTestSession(messages: Array<{
    model: string;
    inputTokens: number;
    outputTokens: number;
    timestamp?: string;
  }>): string {
    const sessionFile = join(tempDir, 'test-session.jsonl');
    const sessionId = 'test-session-123';

    const lines = messages.map((msg, i) => JSON.stringify({
      sessionId,
      timestamp: msg.timestamp || new Date(Date.now() + i * 1000).toISOString(),
      message: {
        id: `msg-${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        model: msg.model,
        usage: {
          input_tokens: msg.inputTokens,
          output_tokens: msg.outputTokens,
        },
      },
    }));

    writeFileSync(sessionFile, lines.join('\n') + '\n');
    return sessionFile;
  }

  it('should return null for non-existent file', () => {
    const result = parseClaudeSession('/tmp/nonexistent-file.jsonl');
    expect(result).toBeNull();
  });

  it('should return null for session with no usage', () => {
    const sessionFile = join(tempDir, 'no-usage.jsonl');
    const content = JSON.stringify({
      sessionId: 'test',
      message: { role: 'user' }
    });
    writeFileSync(sessionFile, content + '\n');

    const result = parseClaudeSession(sessionFile);
    expect(result).toBeNull();
  });

  it('should parse single-model session correctly', () => {
    const sessionFile = createTestSession([
      { model: 'claude-sonnet-4-5-20250929', inputTokens: 1000, outputTokens: 500 },
      { model: 'claude-sonnet-4-5-20250929', inputTokens: 2000, outputTokens: 1000 },
    ]);

    const result = parseClaudeSession(sessionFile);

    expect(result).not.toBeNull();
    expect(result!.model).toBe('claude-sonnet-4-6');  // Normalized
    expect(result!.usage.inputTokens).toBe(3000);
    expect(result!.usage.outputTokens).toBe(1500);
    expect(result!.messageCount).toBe(2);

    // For single-model sessions, cost and cost_v2 should be equal
    expect(result!.cost_v2).toBeDefined();
    expect(result!.cost_v2).toBeCloseTo(result!.cost, 5);

    // Should have model breakdown
    expect(result!.modelBreakdown).toBeDefined();
    expect(result!.modelBreakdown!['claude-sonnet-4-5-20250929']).toBeDefined();
    expect(result!.modelBreakdown!['claude-sonnet-4-5-20250929'].messageCount).toBe(2);
    expect(result!.modelBreakdown!['claude-sonnet-4-5-20250929'].inputTokens).toBe(3000);
    expect(result!.modelBreakdown!['claude-sonnet-4-5-20250929'].outputTokens).toBe(1500);
  });

  it('should calculate costs correctly for multi-model session (Sonnet → Opus)', () => {
    // Simulate auto-upgrade: 5 Sonnet messages, then 2 Opus messages
    const sessionFile = createTestSession([
      // Sonnet messages (cheaper)
      { model: 'claude-sonnet-4-5-20250929', inputTokens: 1000, outputTokens: 500 },
      { model: 'claude-sonnet-4-5-20250929', inputTokens: 1000, outputTokens: 500 },
      { model: 'claude-sonnet-4-5-20250929', inputTokens: 1000, outputTokens: 500 },
      { model: 'claude-sonnet-4-5-20250929', inputTokens: 1000, outputTokens: 500 },
      { model: 'claude-sonnet-4-5-20250929', inputTokens: 1000, outputTokens: 500 },
      // Opus messages (more expensive)
      { model: 'claude-opus-4-6-20251101', inputTokens: 1000, outputTokens: 500 },
      { model: 'claude-opus-4-6-20251101', inputTokens: 1000, outputTokens: 500 },
    ]);

    const result = parseClaudeSession(sessionFile);

    expect(result).not.toBeNull();

    // Model display should show progression
    expect(result!.model).toBe('claude-sonnet-4-6 → claude-opus-4-6');

    // Should have breakdown for both models
    expect(result!.modelBreakdown).toBeDefined();
    expect(Object.keys(result!.modelBreakdown!).length).toBe(2);
    expect(result!.modelBreakdown!['claude-sonnet-4-5-20250929']).toBeDefined();
    expect(result!.modelBreakdown!['claude-opus-4-6-20251101']).toBeDefined();

    // Verify Sonnet breakdown
    const sonnetBreakdown = result!.modelBreakdown!['claude-sonnet-4-5-20250929'];
    expect(sonnetBreakdown.messageCount).toBe(5);
    expect(sonnetBreakdown.inputTokens).toBe(5000);
    expect(sonnetBreakdown.outputTokens).toBe(2500);

    // Verify Opus breakdown
    const opusBreakdown = result!.modelBreakdown!['claude-opus-4-6-20251101'];
    expect(opusBreakdown.messageCount).toBe(2);
    expect(opusBreakdown.inputTokens).toBe(2000);
    expect(opusBreakdown.outputTokens).toBe(1000);

    // Calculate expected costs manually
    // Sonnet: input=$0.003/1k, output=$0.015/1k
    const expectedSonnetCost = (5000 * 0.003 / 1000) + (2500 * 0.015 / 1000);
    expect(sonnetBreakdown.cost).toBeCloseTo(expectedSonnetCost, 5);

    // Opus: input=$0.005/1k, output=$0.025/1k
    const expectedOpusCost = (2000 * 0.005 / 1000) + (1000 * 0.025 / 1000);
    expect(opusBreakdown.cost).toBeCloseTo(expectedOpusCost, 5);

    // cost_v2 should be sum of both
    expect(result!.cost_v2).toBeCloseTo(expectedSonnetCost + expectedOpusCost, 5);

    // CRITICAL: cost_v2 should be GREATER than cost
    // (cost uses first model = Sonnet for all messages, which underestimates)
    expect(result!.cost_v2!).toBeGreaterThan(result!.cost);

    // Verify the underestimation: cost assumes all 7 messages use Sonnet pricing
    const expectedOldCost = (7000 * 0.003 / 1000) + (3500 * 0.015 / 1000);
    expect(result!.cost).toBeCloseTo(expectedOldCost, 5);
  });

  it('should handle multiple model switches', () => {
    // Sonnet → Opus → Sonnet
    const sessionFile = createTestSession([
      { model: 'claude-sonnet-4-5-20250929', inputTokens: 1000, outputTokens: 500 },
      { model: 'claude-opus-4-6-20251101', inputTokens: 1000, outputTokens: 500 },
      { model: 'claude-sonnet-4-5-20250929', inputTokens: 1000, outputTokens: 500 },
    ]);

    const result = parseClaudeSession(sessionFile);

    expect(result).not.toBeNull();
    expect(result!.modelBreakdown).toBeDefined();
    expect(Object.keys(result!.modelBreakdown!).length).toBe(2);

    // Verify Sonnet aggregated correctly (messages 1 + 3)
    const sonnetBreakdown = result!.modelBreakdown!['claude-sonnet-4-5-20250929'];
    expect(sonnetBreakdown.messageCount).toBe(2);
    expect(sonnetBreakdown.inputTokens).toBe(2000);

    // Opus should have 1 message
    const opusBreakdown = result!.modelBreakdown!['claude-opus-4-6-20251101'];
    expect(opusBreakdown.messageCount).toBe(1);
  });

  it('should handle sessions with cache tokens', () => {
    const sessionFile = join(tempDir, 'cache-test.jsonl');
    const content = JSON.stringify({
      sessionId: 'cache-test',
      timestamp: new Date().toISOString(),
      message: {
        model: 'claude-sonnet-4-5-20250929',
        usage: {
          input_tokens: 1000,
          output_tokens: 500,
          cache_read_input_tokens: 5000,
          cache_creation_input_tokens: 2000,
        },
      },
    });
    writeFileSync(sessionFile, content + '\n');

    const result = parseClaudeSession(sessionFile);

    expect(result).not.toBeNull();
    expect(result!.usage.cacheReadTokens).toBe(5000);
    expect(result!.usage.cacheWriteTokens).toBe(2000);

    // Cost should include cache pricing
    expect(result!.cost_v2).toBeDefined();
    expect(result!.cost_v2!).toBeGreaterThan(0);
  });

  it('parses a sanitized real Claude session fixture with exact cache tokens and cost', () => {
    // Derived from /home/eltmon/.claude/projects/-home-eltmon-Projects-overdeck/0452b49d-8d7f-4d2b-8f22-38ed04f260c4.jsonl
    // (2026-06-17). Conversation content, prompt text, and attachments are redacted in the committed fixture.
    const sessionFile = join(CLAUDE_FIXTURE_DIR, 'real-cache-session.jsonl');

    const result = parseClaudeSession(sessionFile);

    expect(result).not.toBeNull();
    expect(result!.model).toBe('claude-sonnet-4-6');
    expect(result!.usage.inputTokens).toBe(3);
    expect(result!.usage.outputTokens).toBe(8);
    expect(result!.usage.cacheReadTokens).toBe(17213);
    expect(result!.usage.cacheWriteTokens).toBe(39899);
    expect(result!.cost_v2).toBe(0.244687);

    const breakdown = result!.modelBreakdown!['claude-sonnet-4-6'];
    expect(breakdown.inputTokens).toBe(3);
    expect(breakdown.outputTokens).toBe(8);
    expect(breakdown.cacheReadTokens).toBe(17213);
    expect(breakdown.cacheWriteTokens).toBe(39899);
    expect(breakdown.cost).toBe(0.244687);
  });

  it('should handle top-level usage field', () => {
    const sessionFile = join(tempDir, 'top-level-usage.jsonl');
    const content = JSON.stringify({
      sessionId: 'top-level-test',
      timestamp: new Date().toISOString(),
      model: 'claude-opus-4-6-20251101',
      usage: {
        input_tokens: 1000,
        output_tokens: 500,
      },
    });
    writeFileSync(sessionFile, content + '\n');

    const result = parseClaudeSession(sessionFile);

    expect(result).not.toBeNull();
    expect(result!.model).toBe('claude-opus-4-6');
    expect(result!.usage.inputTokens).toBe(1000);
    expect(result!.usage.outputTokens).toBe(500);
    expect(result!.cost_v2).toBeDefined();
    expect(result!.modelBreakdown).toBeDefined();
  });

  it('should skip messages with invalid JSON', () => {
    const sessionFile = join(tempDir, 'invalid-json.jsonl');
    const lines = [
      JSON.stringify({
        sessionId: 'test',
        message: {
          model: 'claude-sonnet-4-5-20250929',
          usage: { input_tokens: 1000, output_tokens: 500 }
        }
      }),
      'invalid json line here',
      JSON.stringify({
        sessionId: 'test',
        message: {
          model: 'claude-sonnet-4-5-20250929',
          usage: { input_tokens: 2000, output_tokens: 1000 }
        }
      }),
    ];
    writeFileSync(sessionFile, lines.join('\n') + '\n');

    const result = parseClaudeSession(sessionFile);

    expect(result).not.toBeNull();
    expect(result!.messageCount).toBe(2);  // Should skip invalid line
    expect(result!.usage.inputTokens).toBe(3000);
  });

  it('should use session ID from filename if not in messages', () => {
    const sessionFile = join(tempDir, 'my-session-id.jsonl');
    const content = JSON.stringify({
      message: {
        model: 'claude-sonnet-4-5-20250929',
        usage: { input_tokens: 1000, output_tokens: 500 }
      }
    });
    writeFileSync(sessionFile, content + '\n');

    const result = parseClaudeSession(sessionFile);

    expect(result).not.toBeNull();
    expect(result!.sessionId).toBe('my-session-id');
  });

  it('should default to claude-sonnet-4 if no model found', () => {
    const sessionFile = join(tempDir, 'no-model.jsonl');
    const content = JSON.stringify({
      sessionId: 'test',
      message: {
        usage: { input_tokens: 1000, output_tokens: 500 }
        // No model field
      }
    });
    writeFileSync(sessionFile, content + '\n');

    const result = parseClaudeSession(sessionFile);

    expect(result).not.toBeNull();
    expect(result!.model).toBe('claude-sonnet-4');
    // Should not have modelBreakdown since no model IDs found
    expect(result!.modelBreakdown).toBeUndefined();
  });

  it('should parse a sanitized real Claude Code session fixture', () => {
    const fixturePath = fileURLToPath(
      new URL('../../../src/lib/cost-parsers/__tests__/fixtures/claude/real-session.jsonl', import.meta.url),
    );

    const result = parseClaudeSession(fixturePath);

    expect(result).not.toBeNull();
    expect(result!.model).toBe('claude-sonnet-4-6');
    expect(result!.sessionId).toBe('dce5e02f-4dd7-421d-952e-e6aca624d284');
    expect(result!.messageCount).toBe(1);

    // Usage fields preserved verbatim from the real session
    expect(result!.usage.inputTokens).toBe(3);
    expect(result!.usage.outputTokens).toBe(1);
    expect(result!.usage.cacheReadTokens).toBe(0);
    expect(result!.usage.cacheWriteTokens).toBe(31249);

    // Per-message cost_v2 uses the exact model's pricing
    const expectedCost =
      (3 * 0.003 / 1000) +   // input
      (1 * 0.015 / 1000) +   // output
      (31249 * 0.00375 / 1000); // cache write (5m TTL)
    expect(result!.cost_v2).toBeCloseTo(expectedCost, 5);

    // Model breakdown keyed by exact model ID
    expect(result!.modelBreakdown).toBeDefined();
    expect(result!.modelBreakdown!['claude-sonnet-4-5-20250929']).toBeDefined();
    const breakdown = result!.modelBreakdown!['claude-sonnet-4-5-20250929'];
    expect(breakdown.messageCount).toBe(1);
    expect(breakdown.inputTokens).toBe(3);
    expect(breakdown.outputTokens).toBe(1);
    expect(breakdown.cost).toBeCloseTo(expectedCost, 5);
  });
});

describe('normalizeModelName (QuantumLlama, PAN-3252)', () => {
  it('maps each ql-* model id to the custom provider unchanged', () => {
    for (const model of ['ql-reason-70b', 'ql-swift-8b', 'ql-nano-1b']) {
      expect(normalizeModelName(model)).toEqual({ provider: 'custom', model });
    }
  });

  it('still defaults unknown models to anthropic/claude-sonnet-4', () => {
    expect(normalizeModelName('some-unknown-model')).toEqual({ provider: 'anthropic', model: 'claude-sonnet-4' });
  });
});

describe('normalizeModelName (Sonnet 5.5, PAN-4327)', () => {
  it('keeps claude-sonnet-5-5 distinct from claude-sonnet-5', () => {
    expect(normalizeModelName('claude-sonnet-5-5').model).toBe('claude-sonnet-5-5');
    expect(normalizeModelName('anthropic.claude-sonnet-5-5').model).toBe('claude-sonnet-5-5');
    expect(normalizeModelName('claude-sonnet-5').model).toBe('claude-sonnet-5');
  });
});

describe('normalizeModelName (Opus 5.6 and Sonnet 5.6, PAN-7017)', () => {
  it('maps claude-opus-5-6 forms to themselves and keeps claude-opus-5-5 distinct', () => {
    expect(normalizeModelName('claude-opus-5-6').model).toBe('claude-opus-5-6');
    expect(normalizeModelName('claude-opus-5.6').model).toBe('claude-opus-5-6');
    expect(normalizeModelName('global.anthropic.claude-opus-5-6').model).toBe('claude-opus-5-6');
    expect(normalizeModelName('claude-opus-5-5').model).toBe('claude-opus-5-5');
  });

  it('maps claude-sonnet-5-6 forms to themselves and keeps claude-sonnet-5-5 distinct', () => {
    expect(normalizeModelName('claude-sonnet-5-6').model).toBe('claude-sonnet-5-6');
    expect(normalizeModelName('claude-sonnet-5.6').model).toBe('claude-sonnet-5-6');
    expect(normalizeModelName('global.anthropic.claude-sonnet-5-6').model).toBe('claude-sonnet-5-6');
    expect(normalizeModelName('claude-sonnet-5-5').model).toBe('claude-sonnet-5-5');
  });
});

describe('normalizeModelName (Fable 5.2)', () => {
  it('keeps claude-fable-5-2 distinct from claude-fable-5-1 and claude-fable-5', () => {
    expect(normalizeModelName('claude-fable-5-2').model).toBe('claude-fable-5-2');
    expect(normalizeModelName('anthropic.claude-fable-5-2').model).toBe('claude-fable-5-2');
    expect(normalizeModelName('claude-fable-5.2').model).toBe('claude-fable-5-2');
    expect(normalizeModelName('claude-fable-5-1').model).toBe('claude-fable-5-1');
    expect(normalizeModelName('claude-fable-5').model).toBe('claude-fable-5');
  });
});

describe('normalizeModelName (Haiku 5.5)', () => {
  it('keeps claude-haiku-5-5 distinct from the bare haiku default', () => {
    expect(normalizeModelName('claude-haiku-5-5').model).toBe('claude-haiku-5-5');
    expect(normalizeModelName('anthropic.claude-haiku-5-5').model).toBe('claude-haiku-5-5');
    expect(normalizeModelName('claude-haiku-5.5').model).toBe('claude-haiku-5-5');
  });

  it('keeps claude-haiku-4-5 distinct from claude-haiku-5-5', () => {
    expect(normalizeModelName('claude-haiku-4-5').model).toBe('claude-haiku-4-5');
    expect(normalizeModelName('claude-haiku-4-5-20251001').model).toBe('claude-haiku-4-5');
    expect(normalizeModelName('anthropic.claude-haiku-4-5-20251001-v1:0').model).toBe('claude-haiku-4-5');
  });
});

describe('session file listing (PAN-6441 FR-5)', () => {
  let tempHome: string;
  let originalClaudeProjectsDir: string | undefined;

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), 'pan-6441-sessions-'));
    originalClaudeProjectsDir = process.env.CLAUDE_PROJECTS_DIR;
    process.env.CLAUDE_PROJECTS_DIR = join(tempHome, 'projects');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalClaudeProjectsDir === undefined) delete process.env.CLAUDE_PROJECTS_DIR;
    else process.env.CLAUDE_PROJECTS_DIR = originalClaudeProjectsDir;
    rmSync(tempHome, { recursive: true, force: true });
  });

  function session(dir: string, name: string, mtimeSeconds: number): string {
    const projectDir = join(process.env.CLAUDE_PROJECTS_DIR!, dir);
    mkdirSync(projectDir, { recursive: true });
    const path = join(projectDir, name);
    writeFileSync(path, '{}\n');
    utimesSync(path, mtimeSeconds, mtimeSeconds);
    return path;
  }

  it('getSessionFiles sorts newest-first with at most one stat per file', () => {
    const older = session('-p1', 'a.jsonl', 1_000);
    const newest = session('-p1', 'b.jsonl', 3_000);
    const middle = session('-p1', 'c.jsonl', 2_000);
    session('-p1', 'notes.txt', 4_000);
    const statSpy = vi.spyOn(fs, 'statSync');

    expect(getSessionFiles(join(process.env.CLAUDE_PROJECTS_DIR!, '-p1'))).toEqual([newest, middle, older]);
    expect(statSpy.mock.calls.length).toBeGreaterThan(0);
    expect(statSpy.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it('getAllSessionFiles returns files across project dirs sorted newest-first', () => {
    const p1Old = session('-p1', 'a.jsonl', 1_000);
    const p2New = session('-p2', 'b.jsonl', 4_000);
    const p1New = session('-p1', 'c.jsonl', 3_000);
    const p2Old = session('-p2', 'd.jsonl', 2_000);

    expect(getAllSessionFiles()).toEqual([p2New, p1New, p2Old, p1Old]);
  });
});
