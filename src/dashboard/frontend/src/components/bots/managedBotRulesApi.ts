/**
 * PAN-8192 WI-3: the client for the rules that give managed bots work, `/api/managed-bots/rules`.
 *
 * Only the operator, signed in here, switches a rule on, and sends back the digest of what the page showed them.
 */
import { useQuery } from '@tanstack/react-query';
import type { ManagedBotRule, ManagedBotRuleChange, ManagedBotRuleDetail, ManagedBotRuleInput, ManagedBotRulePreview, ManagedBotRuleRoom } from '@overdeck/contracts';

import { post, postOnce, read, type Unsent } from './managedBotChatsApi';

export const MANAGED_BOT_RULES_QUERY_KEY = ['managed-bot-rules'] as const;
const RULES = '/api/managed-bots/rules';

async function loadRules(): Promise<ManagedBotRule[]> {
  const { rules } = await read<{ rules?: ManagedBotRule[] }>(RULES);
  if (!Array.isArray(rules)) throw new Error('Overdeck gave no list of rules.');
  return rules;
}

// `networkMode`: as the list of bots, a browser without a network must say that it cannot reach Overdeck.
const LIVE = { refetchInterval: 5000, retry: false, networkMode: 'always' } as const;

export const useManagedBotRules = () => useQuery({ queryKey: MANAGED_BOT_RULES_QUERY_KEY, queryFn: loadRules, ...LIVE });

export const useManagedBotRule = (ruleId: string) =>
  useQuery({ queryKey: [...MANAGED_BOT_RULES_QUERY_KEY, ruleId], queryFn: () => read<ManagedBotRuleDetail>(`${RULES}/${encodeURIComponent(ruleId)}`), ...LIVE });

/** The threads of connected chats a rule can answer in. */
export const useManagedBotRuleRooms = () =>
  useQuery({ queryKey: [...MANAGED_BOT_RULES_QUERY_KEY, 'rooms'], queryFn: () => read<{ rooms: ManagedBotRuleRoom[] }>(`${RULES}/rooms`), retry: false, networkMode: 'always' });

/** What saving it would make. Writes nothing. */
export const previewManagedBotRule = (botId: string, rule: ManagedBotRuleInput) => post<ManagedBotRulePreview>(`/api/managed-bots/${botId}/rules/preview`, 'preview', rule);

export const addManagedBotRule = (botId: string, rule: ManagedBotRuleInput) => postOnce<ManagedBotRule>(`/api/managed-bots/${botId}/rules`, 'rule', rule);

export const changeManagedBotRule = (ruleId: string, change: Unsent<ManagedBotRuleChange>) =>
  postOnce<ManagedBotRule | true>(`${RULES}/${ruleId}/change`, change.action === 'remove' ? 'removed' : 'rule', change);
