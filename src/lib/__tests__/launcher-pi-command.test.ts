/** PAN-8474: the exported key decides which OpenAI provider Pi and Oh My Pi use. */
import { describe, expect, it } from 'vitest';

import { buildPiFamilyCommand, exportsOpenAiKey } from '../launcher-pi-command.js';

const unset = 'unset OPENAI_API_KEY\nunset ANTHROPIC_API_KEY\n';
const withKey = `${unset}export OPENAI_API_KEY='${['sk', 'launcher'].join('-')}'\n`;

const command = (harness: 'pi' | 'ohmypi', model: string, providerExports?: string): string =>
  buildPiFamilyCommand({ harness, piMode: 'tui', piSessionDir: '/s', piEffort: 'high', systemPromptFiles: [], model, providerExports }, true).join('\n');

describe.each(['pi', 'ohmypi'] as const)('the model of %s', (harness) => {
  it('is openai/<id> with an exported key, and the key stays out of the command', () => {
    const line = command(harness, 'gpt-6.2-sol', withKey);
    expect(line).toContain("--model 'openai/gpt-6.2-sol'");
    expect(line).not.toContain('sk-');
  });

  it.each([undefined, unset])('is openai-codex/<id> without one', (providerExports) => {
    expect(command(harness, 'gpt-6.2-sol', providerExports)).toContain("--model 'openai-codex/gpt-6.2-sol'");
  });

  it('of another provider does not change', () => {
    expect(command(harness, 'kimi-k2.6', withKey)).toContain("--model 'kimi-coding/kimi-k2.6'");
  });
});

it('does not take the unset line for a key', () => {
  expect(exportsOpenAiKey(unset)).toBe(false);
  expect(exportsOpenAiKey(withKey)).toBe(true);
});
