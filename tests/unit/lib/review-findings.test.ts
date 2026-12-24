import { describe, it, expect } from 'vitest';
import {
  extractMarkdownSection,
  findBlockingFindings,
  isSameBlocker,
  parseBlockingFinding,
  synthesisBlockingHeadings,
} from '../../../src/lib/review-findings.js';

describe('review-findings', () => {
  describe('extractMarkdownSection', () => {
    it('extracts a markdown section by heading', () => {
      const markdown = `
# Title
## Findings
This is the findings section.
## Other
This is other.
`;
      const result = extractMarkdownSection(markdown, 'Findings');
      expect(result).toContain('This is the findings section.');
      expect(result).not.toContain('This is other.');
    });

    it('returns empty string when section not found', () => {
      const markdown = `
# Title
## Other
Content
`;
      const result = extractMarkdownSection(markdown, 'Findings');
      expect(result).toBe('');
    });
  });

  describe('findBlockingFindings', () => {
    it('returns blocking finding titles from report format', () => {
      const markdown = `
# Report
## Findings
### ! First blocking issue
Some details
### ⊗ Second blocking issue
More details
### Non-blocking note
This is not blocking (no ! or ⊗)
`;
      const result = findBlockingFindings(markdown);
      expect(result).toEqual(['First blocking issue', 'Second blocking issue']);
    });

    it('returns empty array when findings section says None', () => {
      const markdown = `
## Findings
None.
`;
      const result = findBlockingFindings(markdown);
      expect(result).toEqual([]);
    });

    it('returns empty array when findings section is missing', () => {
      const markdown = `
# Report
## Other section
Content
`;
      const result = findBlockingFindings(markdown);
      expect(result).toEqual([]);
    });

    it('handles various whitespace in blocking markers', () => {
      const markdown = `
## Findings
###! First
### ! Second
###  !  Third
`;
      const result = findBlockingFindings(markdown);
      expect(result).toContain('First');
      expect(result).toContain('Second');
      expect(result).toContain('Third');
    });
  });

  describe('synthesisBlockingHeadings', () => {
    it('counts blocking findings from synthesis format', () => {
      const synthesis = `
# Synthesis
## Blocking Findings
### [correctness] Issue 1
### [security] Issue 2
### [performance] Issue 3
### [requirements] Issue 4
`;
      const result = synthesisBlockingHeadings(synthesis);
      expect(result).toHaveLength(4);
    });

    it('returns 12 for fixture with 12 headings', () => {
      const headings = Array.from({ length: 12 }, (_, i) => `### [role${i}] Issue ${i + 1}`).join('\n');
      const synthesis = `
# Synthesis
## Blocking Findings
${headings}
`;
      const result = synthesisBlockingHeadings(synthesis);
      expect(result).toHaveLength(12);
    });

    it('returns 0 when Blocking Findings section says None', () => {
      const synthesis = `
# Synthesis
## Blocking Findings
None
`;
      const result = synthesisBlockingHeadings(synthesis);
      expect(result).toHaveLength(0);
    });

    it('returns 0 when Blocking Findings section is missing', () => {
      const synthesis = `
# Synthesis
## Other Section
Content
`;
      const result = synthesisBlockingHeadings(synthesis);
      expect(result).toHaveLength(0);
    });

    it('returns 0 when Blocking Findings section is empty', () => {
      const synthesis = `
# Synthesis
## Blocking Findings

## Other Section
`;
      const result = synthesisBlockingHeadings(synthesis);
      expect(result).toHaveLength(0);
    });

    it('handles case-insensitive None matching', () => {
      const synthesis = `
## Blocking Findings
none.
`;
      const result = synthesisBlockingHeadings(synthesis);
      expect(result).toHaveLength(0);
    });

    it('leaves out notes about prior blockers, and everything in an approved report (PAN-7298)', () => {
      const section = '## Blocking Findings\n### [correctness] New one\n### Prior blocker: fixed\n';
      expect(synthesisBlockingHeadings(section)).toEqual(['[correctness] New one']);
      expect(synthesisBlockingHeadings(`## Verdict: APPROVED\n\n${section}`)).toEqual([]);
      expect(synthesisBlockingHeadings(`## Verdict: CHANGES REQUESTED — not APPROVED yet\n\n${section}`)).toHaveLength(1);
    });
  });

  describe('parseBlockingFinding and isSameBlocker (PAN-7298)', () => {
    const same = (a: string, b: string) => isSameBlocker(parseBlockingFinding(a), parseBlockingFinding(b));

    it('reads category, files and title of a real heading', () => {
      expect(parseBlockingFinding('[correctness] The last net loops — `src/lib/telemetry/service.ts:201` (`survives`), `src/lib/net.ts`')).toMatchObject({
        categories: ['correctness'], files: ['src/lib/telemetry/service.ts', 'src/lib/net.ts'], title: 'the last net loops',
      });
      expect(parseBlockingFinding('[correctness / requirements] A pinned scope disappears — CommandPalette.tsx:846').categories).toEqual(['correctness', 'requirements']);
      // A file named in the sentence is not the place of the finding.
      expect(parseBlockingFinding('[correctness] The import breaks `done.test.ts` — `src/cli/done.ts:40`').files).toEqual(['src/cli/done.ts']);
    });

    it('compares category and file, and titles only when a file is missing', () => {
      expect(same('[correctness] One — `src/a.ts:1`', '[correctness] Two — `src/a.ts:99`')).toBe(true);
      expect(same('[correctness] One — `src/lib/a.ts:1`', '[correctness] One — a.ts:4')).toBe(true);
      expect(same('[correctness] One — `src/a.ts:1`', '[correctness] One — `src/ba.ts:1`')).toBe(false);
      expect(same('[correctness] One — `src/a.ts:1`', '[security] One — `src/a.ts:1`')).toBe(false);
      expect(same('[correctness] It is slow!', '[correctness] It is slow — PR description')).toBe(true);
      expect(same('[correctness]', '[correctness]')).toBe(false);
      expect(same('[security] Runs as root — `docker/Dockerfile:12`', '[security] Still root — `docker/Dockerfile:20`')).toBe(true);
    });
  });
});
