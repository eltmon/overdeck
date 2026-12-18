import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadMilestones, parseCaptions } from '../node/captions.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('parseCaptions', () => {
  it('parses the real em dash line from gource-captions.txt', () => {
    expect(parseCaptions('1789811821|The Cut — Herdr default, state layer removed\n')).toEqual([
      { t: 1789811821, label: 'The Cut — Herdr default, state layer removed' },
    ]);
  });

  it('skips blank lines and # comments, and keeps a | inside the label', () => {
    const text = '# milestones\n\n1768701324|Project begins\r\n  \n1768780289|A | B\n';
    expect(parseCaptions(text)).toEqual([
      { t: 1768701324, label: 'Project begins' },
      { t: 1768780289, label: 'A | B' },
    ]);
  });

  it('names the line number of a line without |', () => {
    expect(() => parseCaptions('1|one\n2|two\nno separator here\n')).toThrow(/line 3\b/);
  });

  it('rejects a time that is not a number', () => {
    expect(() => parseCaptions('soon|later')).toThrow(/line 1\b/);
  });
});

describe('loadMilestones', () => {
  it('reads a captions file and a JSON file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'timelapse-captions-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'captions.txt'), '10|ten\n');
    writeFileSync(join(dir, 'milestones.json'), JSON.stringify([{ t: 20, label: 'twenty', href: 'https://example.com' }]));
    expect(await loadMilestones(join(dir, 'captions.txt'))).toEqual([{ t: 10, label: 'ten' }]);
    expect(await loadMilestones(join(dir, 'milestones.json'))).toEqual([{ t: 20, label: 'twenty', href: 'https://example.com' }]);
  });
});
