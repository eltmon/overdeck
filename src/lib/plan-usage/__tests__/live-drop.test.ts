import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexLiveDropName, liveDropDir, writeLiveDrop } from '../live-drop.js';

// PAN-6054 WI-11: the live-drop file channel.

describe('live drops', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-6054-live-drop-'));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('writes through a temp file and leaves only the target', async () => {
    const dir = liveDropDir(home);
    expect(dir).toBe(join(home, 'cache', 'plan-usage', 'live'));
    await writeLiveDrop('codex-a.json', { primary: { usedPercent: 10 } }, dir);
    expect(JSON.parse(readFileSync(join(dir, 'codex-a.json'), 'utf8'))).toEqual({ primary: { usedPercent: 10 } });
    expect(readdirSync(dir)).toEqual(['codex-a.json']);
    await writeLiveDrop('codex-a.json', { primary: { usedPercent: 20 } }, dir);
    expect(JSON.parse(readFileSync(join(dir, 'codex-a.json'), 'utf8'))).toEqual({ primary: { usedPercent: 20 } });
  });

  it('resolves without throwing when the write fails', async () => {
    const blocker = join(home, 'not-a-dir');
    writeFileSync(blocker, 'file');
    await expect(writeLiveDrop('x.json', { a: 1 }, join(blocker, 'live'))).resolves.toBeUndefined();
  });

  it('sanitises the agent id in the codex file name', () => {
    expect(codexLiveDropName('agent-pan-1-work')).toBe('codex-agent-pan-1-work.json');
    expect(codexLiveDropName('a/b c:d')).toBe('codex-a_b_c_d.json');
  });
});
