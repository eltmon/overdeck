import { renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

vi.mock('../../../../../../packages/xbrief/model.mjs', () => {
  throw new Error('Failed to fetch dynamically imported module');
});

import { MODEL_UNAVAILABLE_MESSAGE } from './planText';
import { usePlanVerdict } from './usePlanVerdict';

it('falls back to JSON with a message when the plan viewer cannot load (PAN-7058)', async () => {
  const { result } = renderHook(() => usePlanVerdict('a.xbrief.json', '{}'));
  expect(result.current).toBe('checking');
  await waitFor(() => expect(result.current).toEqual({ text: '{}', notice: MODEL_UNAVAILABLE_MESSAGE }));
});

it('never loads the model for another file', () => {
  const { result } = renderHook(() => usePlanVerdict('.pan/continues/PAN-1.xbrief.json', '{"version":"1"}'));
  expect(result.current).toBeNull();
});
