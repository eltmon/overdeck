import { readdirSync, type Dirent } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { listClaudeSubagentTranscripts } from '../claude-code.js';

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
