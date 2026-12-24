import type { NeedsYouItem } from '../lib/selectors/needsYou';
import type { Decision } from '../lib/useDecisions';

/** A decision as the Needs-you list holds it, for a test that renders a surface with decisions only. */
export function decisionItem(decision: Decision): NeedsYouItem {
  return { key: `decision:${decision.id}`, kind: 'decision', title: decision.label, ask: '', decision, open: () => {} };
}
