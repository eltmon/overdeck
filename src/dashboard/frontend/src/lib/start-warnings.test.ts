import { beforeEach, describe, expect, it, vi } from 'vitest';

const toast = vi.hoisted(() => ({ success: vi.fn(), warning: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

import { toastStartWarnings } from './start-warnings';

const UNKNOWN = { severity: 'warning' as const, code: 'memory_unknown', informational: true as const, message: 'Available memory could not be read.' };
const TIGHT = { severity: 'warning' as const, code: 'memory_pressure', message: 'Available RAM is tight (3 GB).' };
const acknowledgedMessage = 'Agent started after acknowledging system health warnings.';

describe('toastStartWarnings (PAN-7076)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows the unknown-memory text, and never claims it was acknowledged', () => {
    toastStartWarnings({ guardrails: { warnings: [UNKNOWN] } }, { issueId: 'PAN-1', acknowledgedMessage });
    expect(toast.warning).toHaveBeenCalledWith('PAN-1: Available memory could not be read.', { duration: 8000 });
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('keeps the acknowledged message for a warning the operator confirmed', () => {
    toastStartWarnings({ guardrails: { warnings: [TIGHT, UNKNOWN] } }, { acknowledgedMessage, duration: 6000 });
    expect(toast.success).toHaveBeenCalledWith(acknowledgedMessage, { duration: 6000 });
    expect(toast.warning).toHaveBeenCalledTimes(1);
  });

  it('says nothing for a clean start, or for a confirmed warning without a message', () => {
    toastStartWarnings({});
    toastStartWarnings({ guardrails: { warnings: [TIGHT] } });
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
  });
});
