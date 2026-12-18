/**
 * PAN-6485 WI-1: the list projection cuts long issue descriptions to a
 * 512-character prefix for `GET /api/issues` and the read-model snapshot.
 */
import { describe, expect, it } from 'vitest';

import {
  LIST_DESCRIPTION_LIMIT,
  projectIssueForList,
  projectIssuesForList,
} from '../issue-list-projection.js';

describe('projectIssueForList', () => {
  it('truncates descriptions over 512 chars to 512 chars and sets descriptionTruncated: true without mutating the input', () => {
    const input = { id: 'PAN-1', description: 'x'.repeat(2000) };

    const output = projectIssueForList(input) as typeof input & { descriptionTruncated?: boolean };

    expect(LIST_DESCRIPTION_LIMIT).toBe(512);
    expect(output).not.toBe(input);
    expect(output.id).toBe('PAN-1');
    expect(output.description).toHaveLength(512);
    expect(output.description).toBe(input.description.slice(0, 512));
    expect(output.descriptionTruncated).toBe(true);
    expect(input.description).toHaveLength(2000);
    expect('descriptionTruncated' in input).toBe(false);
  });

  it('leaves descriptions at or under 512 chars and missing descriptions untouched without descriptionTruncated', () => {
    const exact = { id: 'PAN-2', description: 'y'.repeat(512) };
    const short = { id: 'PAN-3', description: 'short' };
    const missing = { id: 'PAN-4' };

    for (const issue of [exact, short, missing]) {
      const output = projectIssueForList(issue);
      expect(output).toBe(issue);
      expect('descriptionTruncated' in output).toBe(false);
    }
  });

  it('handles null and primitive entries safely', () => {
    expect(projectIssueForList(null)).toBeNull();
    expect(projectIssueForList(1)).toBe(1);
    expect(projectIssueForList('x')).toBe('x');
    expect(projectIssuesForList([null, 1, 'x'])).toEqual([null, 1, 'x']);
  });
});
