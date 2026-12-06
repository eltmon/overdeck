import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { formatReviewArtifactTitle, readPlanIssueTitle, stripIssueIdPrefix } from '../review-artifact-title.js';

describe('stripIssueIdPrefix', () => {
  it('strips a bare id prefix followed by a colon', () => {
    expect(stripIssueIdPrefix('PAN-6058: Fix x', 'PAN-6058')).toBe('Fix x');
  });

  it('strips a bracketed id prefix followed by a dash', () => {
    expect(stripIssueIdPrefix('[pan-6058] - Fix x', 'PAN-6058')).toBe('Fix x');
  });

  it('leaves the title unchanged when the bare id is immediately followed by more digits', () => {
    expect(stripIssueIdPrefix('PAN-60581 thing', 'PAN-6058')).toBe('PAN-60581 thing');
  });

  it('leaves the title unchanged when the bare id is immediately followed by a letter', () => {
    expect(stripIssueIdPrefix('PAN-1A fixes', 'PAN-1')).toBe('PAN-1A fixes');
    expect(stripIssueIdPrefix('PAN-1ish', 'PAN-1')).toBe('PAN-1ish');
  });
});

describe('formatReviewArtifactTitle', () => {
  it('collapses whitespace and prefixes the id', () => {
    expect(formatReviewArtifactTitle('PAN-1', 'Fix  the\nboard')).toBe('PAN-1: Fix the board');
  });

  it('falls back to the bare id for a null, empty, or id-only title', () => {
    expect(formatReviewArtifactTitle('PAN-1', null)).toBe('PAN-1');
    expect(formatReviewArtifactTitle('PAN-1', '')).toBe('PAN-1');
    expect(formatReviewArtifactTitle('PAN-1', 'PAN-1')).toBe('PAN-1');
  });

  it('truncates an oversized title to exactly 200 chars ending in an ellipsis', () => {
    const result = formatReviewArtifactTitle('PAN-1', 'x'.repeat(300));
    expect(result).toHaveLength(200);
    expect(result.endsWith('…')).toBe(true);
  });

  it('does not split a surrogate pair when truncating', () => {
    const rest = `${'x'.repeat(191)}😀${'z'.repeat(10)}`;
    const result = formatReviewArtifactTitle('PAN-1', rest);
    expect(result.endsWith('…')).toBe(true);
    const beforeEllipsis = result.slice(0, -1);
    const lastCode = beforeEllipsis.charCodeAt(beforeEllipsis.length - 1);
    expect(lastCode < 0xd800 || lastCode > 0xdbff).toBe(true);
  });
});

describe('readPlanIssueTitle', () => {
  let projectRoot: string;

  beforeEach(() => {
    projectRoot = join(tmpdir(), `review-artifact-title-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  });

  afterEach(() => {
    rmSync(projectRoot, { recursive: true, force: true });
  });

  it('returns plan.title for a workspace holding a draft plan', async () => {
    const workspacePath = join(projectRoot, 'workspaces', 'feature-pan-4242');
    const panDir = join(workspacePath, '.overdeck');
    mkdirSync(panDir, { recursive: true });
    writeFileSync(
      join(panDir, 'spec.vbrief.json'),
      JSON.stringify({
        xBRIEFInfo: { version: '1.0', created: '2026-01-01T00:00:00Z' },
        plan: {
          id: 'pan-4242',
          title: 'Fix the board',
          status: 'active',
          items: [],
          edges: [],
        },
      }, null, 2),
    );

    expect(await readPlanIssueTitle(workspacePath)).toBe('Fix the board');
  });

  it('returns null without throwing for a workspace with no plan', async () => {
    const workspacePath = join(projectRoot, 'workspaces', 'feature-pan-9999');
    mkdirSync(workspacePath, { recursive: true });

    expect(await readPlanIssueTitle(workspacePath)).toBeNull();
  });
});
