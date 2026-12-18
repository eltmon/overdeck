// PAN-6656: the jq row; same wording as the pan install prerequisite line.

// Structurally identical to doctor.ts's CheckResult; re-declared (like
// doctor-socat.ts) because importing it would create a module cycle.
interface CheckResult {
  name: string;
  status: 'ok' | 'warn' | 'error';
  message: string;
  fix?: string;
}

import { describeJqState, probeJq, type JqDeps } from '../../lib/prereqs/jq.js';

export async function checkJq(deps: JqDeps = {}): Promise<CheckResult[]> {
  const line = describeJqState(await probeJq(deps));
  return [{ name: 'jq', status: line.ok ? 'ok' : 'warn', message: line.message, ...(line.fix ? { fix: line.fix } : {}) }];
}
