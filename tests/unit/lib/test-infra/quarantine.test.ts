import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseQuarantineList, readQuarantineList } from '../../../../src/lib/test-infra/quarantine.js';

describe('parseQuarantineList', () => {
  it('returns paths and drops comments, blanks, and trailing whitespace', () => {
    const input = `
# header comment
tests/foo.test.ts  # PAN-123

src/bar.test.ts  # #456
# footer
`;
    expect(parseQuarantineList(input)).toEqual([
      'tests/foo.test.ts',
      'src/bar.test.ts',
    ]);
  });

  it('returns an empty array for empty input', () => {
    expect(parseQuarantineList('')).toEqual([]);
    expect(parseQuarantineList('\n\n# only comments\n')).toEqual([]);
  });
});

describe('readQuarantineList', () => {
  it("reads the project's quarantine file", () => {
    const root = mkdtempSync(join(tmpdir(), 'quarantine-'));
    try {
      mkdirSync(join(root, 'scripts'));
      writeFileSync(join(root, 'scripts', 'flaky-quarantine.txt'), '# header\n\ntests/foo.test.ts  # PAN-123\n');
      expect(readQuarantineList(root)).toEqual(['tests/foo.test.ts']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('returns an empty array when the quarantine file is absent', () => {
    const list = readQuarantineList('/tmp/nonexistent-project-root-12345');
    expect(list).toEqual([]);
  });
});
