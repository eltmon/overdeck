import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveScopeKinds } from '../files-scope-kinds.js';
import type { XBriefDocument, XBriefItem } from '../types.js';

let root: string;
let home: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-6955-scope-kinds-'));
  home = join(root, 'home');
  mkdirSync(home, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function item(overrides: Partial<XBriefItem> = {}): XBriefItem {
  return {
    id: overrides.id ?? 'item-1',
    title: 'Implement behavior',
    status: 'pending',
    narrative: { Action: 'Implement the behavior' },
    ...overrides,
  };
}

function doc(items: XBriefItem[]): XBriefDocument {
  return {
    xBRIEFInfo: { version: '0.5', created: '2026-06-12T00:00:00Z' },
    plan: {
      id: 'PAN-6955',
      title: 'Plan',
      status: 'proposed',
      items,
      edges: [],
    },
  };
}

describe('resolveScopeKinds', () => {
  it('returns file and directory kinds for entries that exist in the home workspace', async () => {
    mkdirSync(join(home, 'hooks'), { recursive: true });
    writeFileSync(join(home, 'hooks', 'stop-hook'), '#!/bin/sh\n');
    mkdirSync(join(home, 'src'), { recursive: true });

    const lookup = await resolveScopeKinds(
      doc([item({ metadata: { files_scope: ['hooks/stop-hook', 'src'] } })]),
      { workspacePath: home, issueId: 'PAN-6955', home: null },
    );

    expect(lookup('hooks/stop-hook')).toBe('file');
    expect(lookup('src')).toBe('directory');
  });

  it('leaves a missing path, an escaping relative path and an outside absolute path unresolved', async () => {
    const outside = join(root, 'outside');
    mkdirSync(outside, { recursive: true });

    const lookup = await resolveScopeKinds(
      doc([item({ metadata: { files_scope: ['missing-thing', '../outside', outside] } })]),
      { workspacePath: home, issueId: 'PAN-6955', home: null },
    );

    expect(lookup('missing-thing')).toBeUndefined();
    expect(lookup('../outside')).toBeUndefined();
    expect(lookup(outside)).toBeUndefined();
  });

  it('resolves an entry in another member worktree for an item naming item.repo', async () => {
    const memberDir = join(root, '.members', 'other-proj', 'feature-pan-6955');
    mkdirSync(join(memberDir, 'hooks'), { recursive: true });
    writeFileSync(join(memberDir, 'hooks', 'stop-hook'), '#!/bin/sh\n');

    const lookup = await resolveScopeKinds(
      doc([item({ repo: 'other-proj', metadata: { files_scope: ['hooks/stop-hook'] } })]),
      { workspacePath: home, issueId: 'PAN-6955', home: 'home-proj' },
    );

    expect(lookup('hooks/stop-hook', 'other-proj')).toBe('file');
  });

  it('resolves without throwing, and leaves the entry unresolved, for an unsafe repo key', async () => {
    const lookup = await resolveScopeKinds(
      doc([item({ repo: '../evil', metadata: { files_scope: ['hooks/stop-hook'] } })]),
      { workspacePath: home, issueId: 'PAN-6955', home: 'home-proj' },
    );

    expect(lookup('hooks/stop-hook', '../evil')).toBeUndefined();
  });

  it('leaves a cancelled item unresolved even when the file exists', async () => {
    mkdirSync(join(home, 'hooks'), { recursive: true });
    writeFileSync(join(home, 'hooks', 'stop-hook'), '#!/bin/sh\n');

    const lookup = await resolveScopeKinds(
      doc([item({ status: 'cancelled', metadata: { files_scope: ['hooks/stop-hook'] } })]),
      { workspacePath: home, issueId: 'PAN-6955', home: null },
    );

    expect(lookup('hooks/stop-hook')).toBeUndefined();
  });
});
