import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { SHARED_MCP_URL } from '../../../packages/contracts/src/mcp-relay.ts';

// PAN-6244 WI-6: the OpenAI plugin directory submission material. Each portal field is a
// `### <Field>` heading followed by one fenced `text` block, as in integrations/claude/SUBMISSION.md.
const submission = readFileSync(new URL('../../../integrations/chatgpt/SUBMISSION.md', import.meta.url), 'utf-8');
// PAN-7694: the policy text moved to docs/legal/privacy.md; the submission file only links to it.
const privacy = readFileSync(new URL('../../../docs/legal/privacy.md', import.meta.url), 'utf-8');
const plugin = JSON.parse(readFileSync(new URL('../../../integrations/chatgpt/plugin.json', import.meta.url), 'utf-8')) as {
  extensions: {
    'com.openai': {
      interface: Record<string, string>;
      review: { test_cases: { positive: { prompt: string }[]; negative: { prompt: string }[] } };
      publication: { release_notes: string };
    };
  };
};
const openai = plugin.extensions['com.openai'];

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

describe('integrations/chatgpt/SUBMISSION.md (PAN-6244)', () => {
  it('repeats the listing fields and release notes of plugin.json exactly', () => {
    const fields: [string, string][] = [
      ['Display name', 'displayName'],
      ['Subtitle', 'shortDescription'],
      ['Description', 'longDescription'],
      ['Developer name', 'developerName'],
      ['Category', 'category'],
      ['Website URL', 'websiteURL'],
      ['Support URL', 'supportURL'],
      ['Privacy policy URL', 'privacyPolicyURL'],
      ['Terms of service URL', 'termsOfServiceURL'],
    ];
    for (const [name, key] of fields) {
      expect(field(name), name).toBe(openai.interface[key]);
    }
    expect(field('Release notes')).toBe(openai.publication.release_notes);
  });

  it('names the shared address as the MCP Server URL', () => {
    expect(field('MCP Server URL')).toBe(SHARED_MCP_URL);
  });

  it('lists every test prompt from plugin.json verbatim in Test cases', () => {
    const testCases = section('Test cases');
    const prompts = [...openai.review.test_cases.positive, ...openai.review.test_cases.negative].map((c) => c.prompt);
    expect(prompts).toHaveLength(8);
    for (const prompt of prompts) expect(testCases, prompt).toContain(prompt);
  });

  it('the privacy policy text says what overdeck.ai can and cannot read, with a contact', () => {
    expect(section('Privacy policy text')).toContain('docs/legal/privacy.md');
    for (const text of ['mcp.overdeck.ai', 'can read', 'cannot read', 'https://overdeck.ai/support']) {
      expect(privacy, text).toContain(text);
    }
  });

  // PAN-7088: 5 minutes is how long the code works, not how long its row (and the email in it) is stored.
  it('the privacy policy text does not give the code validity as the email retention', () => {
    expect(privacy).not.toMatch(/at most (5|five) minutes/i);
    expect(privacy).not.toContain('Sign-in codes: 5 minutes');
    for (const text of ['The code works for 5 minutes', 'an hourly cleanup deletes them', 'restore history']) {
      expect(privacy, text).toContain(text);
    }
  });

  it('names the privacy page first, the demo recording URL field, and the domain challenge', () => {
    const prerequisites = section('Prerequisites (operator)');
    const first = prerequisites.slice(prerequisites.indexOf('\n1. '), prerequisites.indexOf('\n2. '));
    expect(first).toContain('https://overdeck.ai/privacy');
    expect(section('Demo video')).toContain('demo recording URL');
    const domain = section('Domain verification');
    expect(domain).toContain('MCP_GATEWAY_OPENAI_CHALLENGE');
    expect(domain).toContain('/.well-known/openai-apps-challenge');
  });

  it('contains no email address and no 64-character hex string', () => {
    expect(submission).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
    expect(submission).not.toMatch(/\b[0-9a-fA-F]{64}\b/);
  });
});
