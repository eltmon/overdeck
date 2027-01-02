/** PAN-8567: what the phone offers for the model of a conversation, and the lists it takes it from. */
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';

import type { Conversation } from '../../CommandDeck/ConversationList';
import { conversationMessagesQueryKey } from '../../chat/useConversationMessagesStream';
import { modelGroupsOf, type HarnessPolicyDecisions, type PickerModel } from '../../shared/ModelPicker';
import { isEmptyTranscript, modelChoiceOf, switchableGroups, switchHarnessOf } from '../phoneModels';

const chat = (extra: Partial<Conversation> = {}) => ({
  id: 1, name: 'conv-1', status: 'active', sessionAlive: true, claudeSessionId: 's-1', harness: 'claude-code', ...extra,
}) as Conversation;
const stopped = { sessionAlive: false, status: 'ended' } as const;

describe('modelChoiceOf', () => {
  it.each([
    ['an agent', chat(), { agentId: 'agent-1' }, 'agent'],
    ['a linked chat', chat({ origin: 'linked' }), {}, 'elsewhere'],
    ['a vault copy', chat({ origin: 'vault' }), {}, 'elsewhere'],
    ['a chat that waits for its start', chat({ startWait: {} as Conversation['startWait'], claudeSessionId: null, sessionAlive: false }), {}, 'starting'],
    ['a hand-off that is written', chat({ forkStatus: 'handoff' }), {}, 'starting'],
    ['a hand-off that failed', chat({ forkStatus: 'failed' }), {}, 'handoff'],
    ['a chat without a session', chat({ claudeSessionId: null, sessionAlive: false }), {}, 'switch'],
    ['a live Pi', chat({ harness: 'pi' }), {}, 'switch-live'],
    ['a live, empty oh-my-pi', chat({ harness: 'ohmypi' }), { empty: true }, 'switch-live'],
    ['a stopped Pi', chat({ harness: 'pi', ...stopped }), {}, 'handoff'],
    ['an empty Claude Code chat', chat(), { empty: true }, 'fresh'],
    ['a started Claude Code chat', chat(), {}, 'handoff'],
    ['a stopped chat', chat(stopped), {}, 'handoff'],
  ])('%s', (_name, conversation, options, kind) => {
    expect(modelChoiceOf(conversation, { empty: false, ...options })).toBe(kind);
  });
});

describe('isEmptyTranscript', () => {
  const none = { messages: [], workLog: [], streaming: false };
  it.each([
    ['no answer yet', undefined, false],
    ['an empty transcript', none, true],
    ['the server still looks for it', { ...none, discovering: true }, false],
    ['a read that failed', { ...none, error: 'gone' }, false],
    ['a message', { ...none, messages: [{ id: 'm' }] }, false],
    ['a tool call', { ...none, workLog: [{ id: 'w' }] }, false],
    ['older messages', { ...none, history: { hasOlder: true } }, false],
  ])('%s', (_name, cached, empty) => {
    const client = new QueryClient();
    client.setQueryData(conversationMessagesQueryKey('conv-1'), cached);
    expect(isEmptyTranscript(client, 'conv-1')).toBe(empty);
  });
});

describe('the program of a switch', () => {
  const row = (id: string, harness?: PickerModel['harness']): PickerModel => ({ id, label: id, provider: 'p', harness });
  const yes = { allowed: true };
  const no = { allowed: false };
  const decisions: HarnessPolicyDecisions = {
    'gpt-5.5': { 'claude-code': no, pi: yes, codex: yes },
    'claude-opus-5-6': { 'claude-code': yes, pi: no },
    both: { 'claude-code': yes, pi: yes },
    nowhere: { 'claude-code': no },
  };
  it('is the one of the row, then the current one, then Claude Code, then the first allowed', () => {
    expect(switchHarnessOf(row('gpt-5.5', 'codex'), 'pi', decisions, false)).toBe('codex');
    expect(switchHarnessOf(row('both'), 'pi', decisions, false)).toBe('pi');
    expect(switchHarnessOf(row('claude-opus-5-6'), 'pi', decisions, false)).toBe('claude-code');
    expect(switchHarnessOf(row('gpt-5.5'), 'claude-code', decisions, false)).toBe('pi');
  });

  it('is pi for a model of the xAI API, also in a chat that runs on Claude Code (PAN-8570)', () => {
    const xai: HarnessPolicyDecisions = { 'grok-4.7': { 'claude-code': yes, pi: yes } };
    expect(switchHarnessOf(row('grok-4.7', 'pi'), 'claude-code', xai, false)).toBe('pi');
  });

  it('never changes in a live session, and a model without an allowed decision is not listed', () => {
    const groups = [
      { provider: 'a', label: 'A', models: [row('gpt-5.5'), row('gpt-5.5', 'codex'), row('claude-opus-5-6'), row('unknown')] },
      { provider: 'b', label: 'B', models: [row('nowhere')] },
    ];
    expect(switchableGroups(groups, 'pi', decisions, true)).toEqual([{ provider: 'a', label: 'A', models: [row('gpt-5.5')] }]);
    expect(switchableGroups(groups, 'pi', decisions, false).flatMap((group) => group.models.map(({ id }) => id))).toEqual(['gpt-5.5', 'gpt-5.5', 'claude-opus-5-6']);
  });
});

describe('modelGroupsOf', () => {
  it('groups by provider, puts OpenCode last, adds only the OpenRouter favorites, and has no fallback', () => {
    const model = (id: string, harness?: string) => ({ id, name: id, costPer1MTokens: 1, harness });
    const groups = modelGroupsOf(
      { opencode: [model('big')], anthropic: [model('claude-opus-5-6')], openai: [model('gpt-5.5', 'codex')], google: [], openrouter: [model('not-here')] },
      { models: [{ id: 'or/a', name: 'A', promptCostPer1M: null }, { id: 'or/b', name: 'B', promptCostPer1M: 2 }], favorites: ['or/b'] },
    );
    expect(groups.map((group) => [group.provider, group.models.map(({ id }) => id)])).toEqual([
      ['anthropic', ['claude-opus-5-6']], ['openai', ['gpt-5.5']], ['opencode', ['big']], ['openrouter', ['or/b']],
    ]);
    expect(groups[1]!.models[0]!.harness).toBe('codex');
    expect(modelGroupsOf({}, {})).toEqual([]);
  });
});
