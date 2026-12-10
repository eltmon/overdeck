import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  BOT_TASKS_INSTRUCTIONS,
  BOT_TASKS_LEVEL_NOTE,
  botTaskSchedule,
} from '../../../src/dashboard/frontend/src/components/Settings/anywhere/botSnippets';

// PAN-6244 WI-7: the ChatGPT directory package's README, LICENSE and CHANGELOG.
const read = (path: string) => readFileSync(new URL(`../../../integrations/${path}`, import.meta.url));

describe('integrations/chatgpt README, LICENSE and CHANGELOG (PAN-6244)', () => {
  it('LICENSE is a byte copy of integrations/LICENSE', () => {
    expect(read('chatgpt/LICENSE').equals(read('LICENSE'))).toBe(true);
  });

  it('README names the build and check commands, the shared address and the privacy sentence', () => {
    const readme = read('chatgpt/README.md').toString('utf-8');
    for (const text of ['node integrations/chatgpt/scripts/build-zip.mjs', '--check', 'https://mcp.overdeck.ai/mcp', 'overdeck.ai can read']) {
      expect(readme, text).toContain(text);
    }
  });

  it('the first CHANGELOG heading is the plugin.json version', () => {
    const { version } = JSON.parse(read('chatgpt/plugin.json').toString('utf-8')) as { version: string };
    const heading = read('chatgpt/CHANGELOG.md').toString('utf-8').match(/^## (.+)$/m);
    expect(heading?.[1]).toBe(version);
  });
});

describe('integrations/chatgpt README Overdeck tasks (PAN-6366)', () => {
  it('carries the dialog task instructions and level note verbatim', () => {
    const readme = read('chatgpt/README.md').toString('utf-8');
    expect(readme).toContain('## Overdeck tasks');
    expect(readme).toContain(BOT_TASKS_INSTRUCTIONS);
    expect(readme).toContain(BOT_TASKS_LEVEL_NOTE);
    const schedule = botTaskSchedule('chatgpt');
    if (schedule !== null) expect(readme).toContain(schedule.prompt);
    else expect(readme).toContain('not been verified live');
  });
});
