/** PAN-8064: what the copy for a workspace of Overdeck holds, and what it never holds. */
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { isUnchangedTestCopy, testConfigYaml, testProjectsYaml } from '../overdeck-test-config.js';

/** Built here, because a scanner refuses a pushed text that looks like a token. */
const token = ['ghp', 'a1'.repeat(18)].join('_');

const CONFIG = `
# an old key: marker-comment
models:
  default_conversation_model: claude-opus-5-6
  providers:
    zai: { enabled: true, api_key: marker-provider }
roles:
  work:
    model: claude-opus-5-6 # marker-inline
    mcpServers:
      x: { headers: { Authorization: marker-header } }
    env: { SOMETHING: marker-env }
    note: use ${token} here
    list: [plain, ${token}]
api_keys: { openai: marker-api }
tracker_keys: { linear: marker-tracker }
user_access: [marker-access]
brand_new_section: { value: marker-unknown }
ui: { language: en, editor: 'env EDITOR_TOKEN=marker-assigned code {path}', other: 'code {path}' }
`;

describe('testConfigYaml', () => {
  it('holds the models and roles, and no secret', () => {
    const copy = testConfigYaml(CONFIG);

    expect(copy).not.toMatch(/marker/);
    expect(copy).not.toContain(token);
    expect(parse(copy)).toEqual({
      models: { default_conversation_model: 'claude-opus-5-6', providers: { zai: { enabled: true } } },
      roles: { work: { model: 'claude-opus-5-6', list: ['plain'] } },
      ui: { language: 'en', other: 'code {path}' },
    });
  });

  it('writes a copy of an empty file', () => {
    expect(parse(testConfigYaml(''))).toEqual({});
  });
});

describe('testProjectsYaml', () => {
  it('holds only the project itself, and of it only the listed fields', async () => {
    const source = JSON.stringify({ projects: {
      mine: { name: 'Mine', path: '/srv/mine/', issue_prefix: 'MI', github_repo: 'o/mine', hume: { api_key: 'marker-hume' }, tests: { e2e: { command: 'marker-command' } } },
      other: { name: 'marker-other', path: '/srv/other' },
    } });

    const copy = await testProjectsYaml(source, '/srv/mine');

    expect(copy).not.toMatch(/marker/);
    expect(parse(copy)).toEqual({ projects: { mine: { name: 'Mine', path: '/srv/mine/', issue_prefix: 'MI', github_repo: 'o/mine' } } });
  });
});

describe('isUnchangedTestCopy', () => {
  it('knows the copy again until one byte of it changes', () => {
    const copy = testConfigYaml(CONFIG);

    expect(copy.split('\n')[1]).toMatch(/^# sha256:[0-9a-f]{64}$/);
    expect(isUnchangedTestCopy(copy)).toBe(true);
    expect(isUnchangedTestCopy(`${copy}#`)).toBe(false);
    expect(isUnchangedTestCopy(copy.replace('claude-opus', 'claude-opux'))).toBe(false);
    expect(isUnchangedTestCopy(CONFIG)).toBe(false);
    expect(isUnchangedTestCopy('')).toBe(false);
  });
});
