import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { writePendingComposerCommand } from '../../../lib/pendingComposerCommand';
import { usePendingComposerCommand } from '../usePendingComposerCommand';

beforeEach(() => {
  sessionStorage.clear();
});

describe('usePendingComposerCommand (PAN-6034)', () => {
  it('submits once, after the session comes alive', () => {
    writePendingComposerCommand({ conversationName: 'conv-a', command: '/pan status' });
    const submit = vi.fn();
    const { rerender } = renderHook(
      ({ alive }: { alive: boolean }) => usePendingComposerCommand('conv-a', alive, submit),
      { initialProps: { alive: false } },
    );
    expect(submit).not.toHaveBeenCalled();
    rerender({ alive: true });
    expect(submit).toHaveBeenCalledTimes(1);
    rerender({ alive: true });
    rerender({ alive: false });
    rerender({ alive: true });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("does nothing without a hand-off for this conversation", () => {
    writePendingComposerCommand({ conversationName: 'conv-b', command: '/pan status' });
    const submit = vi.fn();
    renderHook(() => usePendingComposerCommand('conv-a', true, submit));
    expect(submit).not.toHaveBeenCalled();
  });
});
