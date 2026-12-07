import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { relayHostnameFor } from '../../../packages/contracts/src/mcp-relay.ts';

// PAN-6237 WI-11: the Claude directory submission material. Each portal field is a
// `### <Field>` heading followed by one fenced `text` block (D-9).
const submission = readFileSync(new URL('../../../integrations/claude/SUBMISSION.md', import.meta.url), 'utf-8');

function field(name: string): string {
  const match = submission.match(new RegExp(`^### ${name}\\n\\n\`\`\`text\\n([\\s\\S]*?)\\n\`\`\`$`, 'm'));
  if (!match?.[1]) throw new Error(`SUBMISSION.md has no "### ${name}" field with a text block`);
  return match[1];
}

function section(heading: string): string {
  const start = submission.indexOf(`\n## ${heading}\n`);
  expect(start, heading).toBeGreaterThan(-1);
  const next = submission.indexOf('\n## ', start + 1);
  return submission.slice(start, next === -1 ? undefined : next);
}

describe('integrations/claude/SUBMISSION.md', () => {
  it('keeps every listing field inside the portal limits', () => {
    expect(field('Server name').length).toBeLessThanOrEqual(100);
    expect(field('One-liner').length).toBeLessThanOrEqual(200);
    expect(field('Description').length).toBeLessThanOrEqual(2000);
    const categories = field('Categories').split('\n').filter((line) => line.trim());
    expect(categories.length).toBeGreaterThanOrEqual(1);
    expect(categories.length).toBeLessThanOrEqual(5);
    expect(field('Slug')).toMatch(/^[a-z0-9-]+$/);
    for (const name of ['Documentation URL', 'Privacy policy URL', 'Support contact']) {
      expect(field(name), name).toMatch(/^https:\/\//);
    }
  });

  it('the URL pattern accepts relay URLs and a hyphenated chosen label', () => {
    const pattern = field('URL pattern');
    expect(pattern).toBe(String.raw`^https://[a-z0-9-]+\.mcp\.overdeck\.ai/mcp$`);
    const re = new RegExp(pattern);
    expect(re.test(`https://${relayHostnameFor('abcdefghijk2')}/mcp`)).toBe(true);
    expect(re.test('https://my-brand.mcp.overdeck.ai/mcp')).toBe(true);
  });

  it('the URL pattern rejects other hosts, http, other paths and the control host', () => {
    const re = new RegExp(field('URL pattern'));
    for (const url of [
      'https://mcp-relay.overdeck.ai/mcp',
      'http://abcdefghijk2.mcp.overdeck.ai/mcp',
      'https://abcdefghijk2.mcp.overdeck.ai.evil.com/mcp',
      'https://abcdefghijk2.mcp.overdeck.ai/mcp/x',
      'https://a.b.mcp.overdeck.ai/mcp',
    ]) {
      expect(re.test(url), url).toBe(false);
    }
  });

  it('lists publishing the privacy policy first and says a person approves the reviewer sign-in', () => {
    const prerequisites = section('Prerequisites (operator)');
    const firstItem = prerequisites.match(/^1\. .*$/m)?.[0] ?? '';
    expect(firstItem).toContain('https://overdeck.ai/privacy');
    const reviewer = section('Reviewer notes');
    expect(reviewer).toContain('approval code');
    expect(reviewer).toContain('approves it');
  });

  it('contains no email address', () => {
    expect(submission).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  });
});
