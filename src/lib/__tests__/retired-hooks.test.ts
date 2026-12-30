import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { retireOldHooks } from '../retired-hooks.js';
import { listCandidateCheckouts } from '../legacy-tldr-cleanup.js';
import { pruneRetiredOverdeckHooks } from '../retired-hooks-prune.js';

// PAN-4429, PAN-8130: the entries of retired hooks go before their files.

describe('pruneRetiredOverdeckHooks', () => {
  const binDir = '/home/user/.overdeck/bin';

  it('removes both command forms and keeps unrelated hooks in the same group', () => {
    const settings = {
      hooks: {
        PreToolUse: [
          {
            matcher: 'Read',
            hooks: [
              { type: 'command', command: '/home/user/.overdeck/bin/tldr-read-enforcer' },
              { type: 'command', command: '/custom/read-hook' },
            ],
          },
        ],
        PostToolUse: [
          { matcher: 'Edit|Write', hooks: [{ type: 'command', command: '$HOME/.overdeck/bin/tldr-post-edit' }] },
          { matcher: '.*', hooks: [{ type: 'command', command: '/home/user/.overdeck/bin/overdeck-hook.cjs' }] },
        ],
      },
    };

    const removed = pruneRetiredOverdeckHooks(settings, binDir);

    expect(removed.sort()).toEqual(['PostToolUse:tldr-post-edit', 'PreToolUse:tldr-read-enforcer']);
    expect(settings.hooks.PreToolUse).toEqual([
      { matcher: 'Read', hooks: [{ type: 'command', command: '/custom/read-hook' }] },
    ]);
    expect(settings.hooks.PostToolUse).toEqual([
      { matcher: '.*', hooks: [{ type: 'command', command: '/home/user/.overdeck/bin/overdeck-hook.cjs' }] },
    ]);
  });

  it('returns nothing when no retired hook is registered', () => {
    const settings = {
      hooks: { Stop: [{ matcher: '.*', hooks: [{ type: 'command', command: '/home/user/.overdeck/bin/overdeck-hook.cjs' }] }] },
    };
    const before = JSON.stringify(settings);
    expect(pruneRetiredOverdeckHooks(settings, binDir)).toEqual([]);
    expect(JSON.stringify(settings)).toBe(before);
  });
});

describe('retireOldHooks', () => {
  let root: string;
  let mcpPath: string;
  let binDir: string;
  let claudeDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pan-retired-hooks-'));
    mcpPath = join(root, 'mcp.json');
    binDir = join(root, 'bin');
    claudeDir = join(root, 'project', '.claude');
    mkdirSync(claudeDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    for (const name of ['tldr-read-enforcer', 'stop-hook', 'agent-isolation-guard', 'overdeck-hook.cjs', 'my-own-script']) writeFileSync(join(binDir, name), '');
  });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  const retire = () => retireOldHooks({ checkouts: [join(root, 'project'), join(root, 'gone')], binDir, mcpPath });
  const entry = (command: string) => JSON.stringify({ hooks: { Stop: [{ matcher: '.*', hooks: [{ type: 'command', command }] }] } });

  it('deletes the retired files and no other, and does nothing the second time', () => {
    expect(retire()).toEqual({ deleted: ['tldr-read-enforcer', 'stop-hook'], filesUpdated: [] });
    expect(readdirSync(binDir).sort()).toEqual(['agent-isolation-guard', 'my-own-script', 'overdeck-hook.cjs']);
    expect(retire()).toEqual({ deleted: [], filesUpdated: [] });
  });

  it('removes old entries from the files of a checkout, and leaves unreadable files', () => {
    writeFileSync(join(claudeDir, 'settings.json'), entry('/home/other/.overdeck/bin/stop-hook'));
    writeFileSync(join(claudeDir, 'settings.local.json'), '{ broken');
    writeFileSync(join(claudeDir, 'mcp.json'), JSON.stringify({ mcpServers: { tldr: { command: '.venv/bin/tldr-mcp' } } }));

    expect(retire().filesUpdated).toEqual([join(claudeDir, 'settings.json'), join(claudeDir, 'mcp.json')]);
    expect(JSON.parse(readFileSync(join(claudeDir, 'settings.json'), 'utf-8'))).toEqual({ hooks: { Stop: [] } });
    expect(readFileSync(join(claudeDir, 'settings.local.json'), 'utf-8')).toBe('{ broken');
    expect(JSON.parse(readFileSync(join(claudeDir, 'mcp.json'), 'utf-8'))).toEqual({ mcpServers: {} });
  });

  it('keeps the bytes of a checkout file without an old entry', () => {
    const own = entry('/custom/stop-hook');
    writeFileSync(join(claudeDir, 'settings.json'), own);
    expect(retire().filesUpdated).toEqual([]);
    expect(readFileSync(join(claudeDir, 'settings.json'), 'utf-8')).toBe(own);
  });

  it('removes the tldr-mcp server that Overdeck wrote, and keeps other servers', () => {
    const others = { playwright: { command: 'npx' }, other: { command: '/opt/tldr-server' } };
    writeFileSync(mcpPath, JSON.stringify({ mcpServers: { tldr: { command: '.venv/bin/tldr-mcp', args: ['--project', '.'] }, ...others } }));
    expect(retire().filesUpdated).toEqual([mcpPath]);
    expect(JSON.parse(readFileSync(mcpPath, 'utf-8'))).toEqual({ mcpServers: others });
  });
});

describe('listCandidateCheckouts', () => {
  it('lists each project root and the directories under its workspaces/', () => {
    const root = mkdtempSync(join(tmpdir(), 'pan-retired-checkouts-'));
    try {
      mkdirSync(join(root, 'workspaces', 'feature-a'), { recursive: true });
      writeFileSync(join(root, 'workspaces', 'stray-file'), '');
      const projects = [
        { key: 'p', config: { name: 'p', path: root } },
        { key: 'gone', config: { name: 'gone', path: join(root, 'missing') } },
      ] as unknown as Parameters<typeof listCandidateCheckouts>[0];

      expect(listCandidateCheckouts(projects)).toEqual([root, join(root, 'workspaces', 'feature-a')]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
