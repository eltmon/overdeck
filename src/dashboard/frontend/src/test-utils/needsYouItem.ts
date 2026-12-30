import type { NeedsYouItem } from '../lib/selectors/needsYou';
import type { Decision } from '../lib/useDecisions';

/** What a decision of its own carries; one without any of it is an agent or a conversation that waits. */
const OWN_PAYLOADS = [
  'agentRequest', 'mcpSignIn', 'diskAlert', 'unreachableMachine', 'harnessUpdate', 'planHomeDrift', 'githubApp', 'backendRestart', 'usageLimitHold',
  'planUsageAlert', 'connectorNotice', 'connectorRequest', 'chatPlace', 'budgetHold', 'agentQuestion', 'operatorPush',
] as const satisfies ReadonlyArray<keyof Decision>;

/** A decision as the Needs-you list holds it: one that waits on this machine arrives as the item's subject. */
export function decisionItem(decision: Decision): NeedsYouItem {
  const base = { title: decision.label, ask: '', open: () => {} };
  if (decision.remote || OWN_PAYLOADS.some((name) => decision[name] !== undefined)) {
    return { ...base, key: `decision:${decision.id}`, kind: 'decision', decision };
  }
  const { id, label, kinds, blocking: _, issueTitle: __, ...rest } = decision;
  const subject = { ...rest, agentId: id, kinds: [...kinds], permissionRequestIds: [], conversationTitle: label };
  return { ...base, key: `${decision.source}:${id}`, kind: 'pending-input', subjects: [subject], subject, ...(decision.issueId ? { issueId: decision.issueId } : {}) };
}
