import { describe, expect, it } from 'vitest';

import { countRedactions, redactBundleText, redactConfigYaml } from '../../../../src/lib/diagnostics/redact.js';

const RUNTIME_ANTHROPIC_SECRET = ['sk', 'ant', 'api03', 'Q'.repeat(40)].join('-');
const RUNTIME_GITHUB_TOKEN = `gh${'p_'}${'A'.repeat(36)}`;

describe('redactConfigYaml', () => {
  it('redacts a key-name match that redactSensitiveText misses (linear_api_key)', () => {
    const input = `linear_api_key: ${RUNTIME_ANTHROPIC_SECRET}`;
    expect(redactConfigYaml(input)).toBe('linear_api_key: [REDACTED]');
  });

  it('redacts a quoted secret-looking key', () => {
    const input = 'github_token: "abc"';
    expect(redactConfigYaml(input)).toBe('github_token: [REDACTED]');
  });

  it('leaves non-secret-looking values unchanged', () => {
    const input = ['max_tokens: 4096', 'enabled: true', 'api_key: $OPENAI_API_KEY'].join('\n');
    expect(redactConfigYaml(input)).toBe(input);
  });

  it('collapses a block scalar under a secret key to one REDACTED line and preserves the next sibling key', () => {
    const input = [
      'private_key: |',
      '  -----BEGIN PRIVATE KEY-----',
      '  abcdef1234567890',
      '  -----END PRIVATE KEY-----',
      'next_key: value',
    ].join('\n');

    const expected = ['private_key: [REDACTED]', 'next_key: value'].join('\n');
    expect(redactConfigYaml(input)).toBe(expected);
  });
});

describe('config.yaml secrets by path (PAN-5687)', () => {
  // Fixture values are built at runtime so no token-shaped literal sits in the repo.
  const VALUES = {
    linear: ['lin', 'api', 'F'.repeat(40)].join('_'),
    jira: `ATATT${'3xF'.repeat(12)}`,
    rally: `_${'r'.repeat(30)}`,
    gitlab: ['glpat', 'G'.repeat(20)].join('-'),
    github: RUNTIME_GITHUB_TOKEN,
    topic: 'overdeck-fixture-topic-7f3a91',
  };
  const config = [
    'tracker_keys:',
    `  linear: ${VALUES.linear}`,
    `  jira: ${VALUES.jira}`,
    `  rally: "${VALUES.rally}"`,
    `  gitlab: ${VALUES.gitlab}`,
    `  github: ${VALUES.github}`,
    '  jira_email: dev@example.com',
    '  jira_base_url: https://acme.atlassian.net',
    'push:',
    '  ntfy:',
    '    url: https://ntfy.sh',
    `    topic: ${VALUES.topic}`,
    'projects_note:',
    '  topic: release-notes',
  ].join('\n');
  const bundled = redactBundleText(config, { kind: 'config' });

  it.each(Object.entries(VALUES))('redacts %s', (_name, value) => {
    expect(bundled).not.toContain(value);
  });

  it('marks each tracker key and the ntfy topic as redacted, keeping the Jira email, the site and the ntfy url', () => {
    for (const key of ['linear', 'jira', 'rally', 'gitlab', 'github']) expect(bundled).toContain(`  ${key}: [REDACTED]`);
    expect(bundled).toContain('    topic: [REDACTED]');
    expect(bundled).toContain('  jira_email: dev@example.com');
    expect(bundled).toContain('  jira_base_url: https://acme.atlassian.net');
    expect(bundled).toContain('    url: https://ntfy.sh');
  });

  it('judges a key by its full path: a topic outside push.ntfy stays', () => {
    expect(bundled).toContain('  topic: release-notes');
  });

  it('redacts a flow-style map under a secret parent whole', () => {
    const flow = [
      `tracker_keys: {linear: ${VALUES.linear}, jira: ${VALUES.jira}}`,
      `push: {ntfy: {url: https://ntfy.sh, topic: ${VALUES.topic}}}`,
      `api_keys: {openai: ${VALUES.rally}}`,
      'agents: {rtk: {enabled: true}}',
    ].join('\n');
    const out = redactBundleText(flow, { kind: 'config' });
    for (const value of [VALUES.linear, VALUES.jira, VALUES.topic, VALUES.rally]) expect(out).not.toContain(value);
    expect(out).toContain('tracker_keys: [REDACTED]');
    expect(out).toContain('agents: {rtk: {enabled: true}}');
  });
});

describe('redactBundleText', () => {
  it('redacts a config entry secret by key name', () => {
    const input = `linear_api_key: ${RUNTIME_ANTHROPIC_SECRET}`;
    const out = redactBundleText(input, { kind: 'config' });
    expect(out).toContain('[REDACTED');
    expect(out).not.toContain(RUNTIME_ANTHROPIC_SECRET);
  });

  it('redacts a shape-matched token in plain log text', () => {
    const input = `auth failed for token ${RUNTIME_GITHUB_TOKEN}`;
    const out = redactBundleText(input, { kind: 'text' });
    expect(out).toContain('[REDACTED_TOKEN]');
    expect(out).not.toContain(RUNTIME_GITHUB_TOKEN);
  });

  it('replaces every occurrence of home with ~ when home is non-empty', () => {
    const home = '/home/exampleuser';
    const input = `log file at ${home}/.overdeck/logs/dashboard.log and ${home}/.overdeck.env`;
    const out = redactBundleText(input, { kind: 'text', home });
    expect(out).not.toContain(home);
    expect(out).toBe('log file at ~/.overdeck/logs/dashboard.log and ~/.overdeck.env');
  });

  it('does not touch home when it is empty', () => {
    const input = 'plain text with no secrets';
    expect(redactBundleText(input, { kind: 'text', home: '' })).toBe(input);
  });
});

describe('countRedactions', () => {
  it('counts every [REDACTED marker occurrence', () => {
    const text = 'a [REDACTED] b [REDACTED_TOKEN] c [REDACTED_API_KEY] d';
    expect(countRedactions(text)).toBe(3);
  });

  it('returns 0 when there are no markers', () => {
    expect(countRedactions('nothing redacted here')).toBe(0);
  });
});

describe('smee channel URLs (PAN-5701)', () => {
  it('redacts a smee.io channel URL in a log excerpt', () => {
    const out = redactBundleText('Connected to https://smee.io/AbCdEf123_xyz-9\nForwarding to http://localhost:3011/api/webhooks/github', { kind: 'text' });
    expect(out).toContain('https://smee.io/[REDACTED]');
    expect(out).not.toContain('AbCdEf123_xyz-9');
    expect(out).toContain('http://localhost:3011/api/webhooks/github');
    expect(redactBundleText('see HTTPS://www.SMEE.io/Chan_1', { kind: 'text' })).toBe('see https://smee.io/[REDACTED]');
  });
});
