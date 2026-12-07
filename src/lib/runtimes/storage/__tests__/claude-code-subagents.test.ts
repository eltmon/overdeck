import { readdirSync, type Dirent } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  claudeSessionDirForTranscript,
  listClaudeSessionSubagentTranscripts,
  listClaudeSubagentTranscripts,
} from '../claude-code.js';

const UUID = '12345678-90ab-cdef-1234-567890abcdef';

describe('listClaudeSubagentTranscripts (PAN-6212 WI-3)', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'claude-subagents-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function buildFixtureTree(): Promise<void> {
    const sessionDir = join(root, UUID);
    await mkdir(join(sessionDir, 'subagents', 'workflows', 'wf_x'), { recursive: true });
    await mkdir(join(sessionDir, 'tool-results'), { recursive: true });
    await mkdir(join(root, 'memory', 'subagents'), { recursive: true });

    await writeFile(join(sessionDir, 'subagents', 'agent-a1.jsonl'), '{}\n');
    await writeFile(join(sessionDir, 'subagents', 'agent-a1.meta.json'), '{}');
    await writeFile(join(sessionDir, 'subagents', 'workflows', 'wf_x', 'agent-w1.jsonl'), '{}\n');
    await writeFile(join(sessionDir, 'subagents', 'workflows', 'wf_x', 'journal.jsonl'), '{}\n');
    await writeFile(join(sessionDir, 'tool-results', 'agent-z.jsonl'), '{}\n');
    await writeFile(join(root, 'memory', 'subagents', 'agent-m.jsonl'), '{}\n');
    await writeFile(join(root, `${UUID}.jsonl`), '{}\n');
  }

  it('returns exactly the two agent-*.jsonl transcripts with an empty errors list', async () => {
    await buildFixtureTree();

    const { transcripts, errors } = listClaudeSubagentTranscripts(root);

    expect(errors).toEqual([]);
    expect(transcripts).toHaveLength(2);
    expect(transcripts.every((t) => t.parentSessionId === UUID)).toBe(true);
    expect(transcripts.map((t) => t.path).sort()).toEqual([
      join(root, UUID, 'subagents', 'agent-a1.jsonl'),
      join(root, UUID, 'subagents', 'workflows', 'wf_x', 'agent-w1.jsonl'),
    ].sort());
  });

  it('excludes meta files, journals, tool-results and non-UUID directories', async () => {
    await buildFixtureTree();

    const { transcripts } = listClaudeSubagentTranscripts(root);
    const paths = transcripts.map((t) => t.path);

    expect(paths).not.toContain(join(root, UUID, 'subagents', 'agent-a1.meta.json'));
    expect(paths).not.toContain(join(root, UUID, 'subagents', 'workflows', 'wf_x', 'journal.jsonl'));
    expect(paths).not.toContain(join(root, UUID, 'tool-results', 'agent-z.jsonl'));
    expect(paths).not.toContain(join(root, 'memory', 'subagents', 'agent-m.jsonl'));
  });

  it('returns empty transcripts and errors for a projectDir that does not exist', () => {
    const result = listClaudeSubagentTranscripts(join(root, 'does-not-exist'));

    expect(result).toEqual({ transcripts: [], errors: [] });
  });

  it('records one errors entry for a non-ENOENT read failure under <uuid>/subagents', async () => {
    await buildFixtureTree();

    const readDir = (path: string): Dirent[] => {
      if (path.endsWith(join(UUID, 'subagents'))) {
        const err = new Error('permission denied') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return readdirSync(path, { withFileTypes: true });
    };

    const { transcripts, errors } = listClaudeSubagentTranscripts(root, readDir);

    expect(transcripts).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.path.endsWith('/subagents')).toBe(true);
  });

  it('leaves errors empty for an ENOENT read failure', async () => {
    await buildFixtureTree();

    const readDir = (path: string): Dirent[] => {
      if (path.endsWith(join(UUID, 'subagents'))) {
        const err = new Error('no such file or directory') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      }
      return readdirSync(path, { withFileTypes: true });
    };

    const { transcripts, errors } = listClaudeSubagentTranscripts(root, readDir);

    expect(transcripts).toEqual([]);
    expect(errors).toEqual([]);
  });
});

describe('listClaudeSessionSubagentTranscripts (PAN-6221 WI-1)', () => {
  let sessionDir: string;

  beforeEach(async () => {
    sessionDir = join(await mkdtemp(join(tmpdir(), 'claude-session-subagents-')), UUID);
    await mkdir(sessionDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(join(sessionDir, '..'), { recursive: true, force: true });
  });

  it('returns both layouts sorted and ignores meta files and journals', async () => {
    await mkdir(join(sessionDir, 'subagents', 'workflows', 'wf_1'), { recursive: true });
    await writeFile(join(sessionDir, 'subagents', 'agent-a.jsonl'), '{}\n');
    await writeFile(join(sessionDir, 'subagents', 'agent-a.meta.json'), '{}');
    await writeFile(join(sessionDir, 'subagents', 'workflows', 'wf_1', 'agent-b.jsonl'), '{}\n');
    await writeFile(join(sessionDir, 'subagents', 'workflows', 'wf_1', 'journal.jsonl'), '{}\n');

    const result = listClaudeSessionSubagentTranscripts(sessionDir);

    expect(result).toEqual({
      transcripts: [
        join(sessionDir, 'subagents', 'agent-a.jsonl'),
        join(sessionDir, 'subagents', 'workflows', 'wf_1', 'agent-b.jsonl'),
      ],
      errors: [],
    });
  });

  it('returns empty transcripts and errors when subagents/ is missing', () => {
    expect(listClaudeSessionSubagentTranscripts(sessionDir)).toEqual({ transcripts: [], errors: [] });
  });

  it('returns a non-ENOENT read failure in errors', () => {
    const readDir = (path: string): Dirent[] => {
      const err = new Error('permission denied') as NodeJS.ErrnoException;
      err.code = 'EACCES';
      throw Object.assign(err, { path });
    };

    const result = listClaudeSessionSubagentTranscripts(sessionDir, readDir);

    expect(result.transcripts).toEqual([]);
    expect(result.errors).toEqual([{ path: join(sessionDir, 'subagents'), error: 'permission denied' }]);
  });
});

describe('claudeSessionDirForTranscript (PAN-6221 WI-1)', () => {
  it('returns <p>/<uuid> for the main transcript <p>/<uuid>.jsonl', () => {
    expect(claudeSessionDirForTranscript(join('/p', `${UUID}.jsonl`), UUID)).toBe(join('/p', UUID));
  });

  it('returns null for a subagent transcript path', () => {
    expect(claudeSessionDirForTranscript(join('/p', UUID, 'subagents', 'agent-x.jsonl'), UUID)).toBeNull();
  });

  it('returns null for a non-UUID session id', () => {
    expect(claudeSessionDirForTranscript(join('/p', 'not-a-uuid.jsonl'), 'not-a-uuid')).toBeNull();
  });
});
