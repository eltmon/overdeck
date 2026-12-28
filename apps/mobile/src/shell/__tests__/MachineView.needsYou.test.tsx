/** PAN-7177, PAN-7283: the phone app reads the needs-you feeds and the one list in one request, as the browser does. */
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../../../../../src/dashboard/frontend/src/components/mobile/MobileApp', () => ({ default: () => null }));
vi.mock('../telemetry', () => ({ bootPhoneTelemetry: async () => () => {} }));
vi.mock('../UpdatingBanner', () => ({ UpdatingBanner: () => null }));

import { useConnectionState } from '../../../../../src/dashboard/frontend/src/lib/connectionState';
import { useNeedsYouPush } from '../../../../../src/dashboard/frontend/src/lib/needsYouPush';
import { MachineView } from '../MachineView';

afterEach(() => {
  cleanup();
  useConnectionState.setState({ streamLive: false });
  useNeedsYouPush.setState({ firstAnswers: null });
  vi.unstubAllGlobals();
});

it('stops polling the feeds once the combined read has answered', async () => {
  const fetchMock = vi.fn(async (_url: RequestInfo | URL) => Response.json({ revision: 1, feeds: {} }));
  vi.stubGlobal('fetch', fetchMock);
  useConnectionState.setState({ streamLive: true });
  render(<MachineView label="desk" onMachines={() => {}} onSettings={() => {}} />);
  // PAN-7795: no number before every source has answered.
  expect(useNeedsYouPush.getState().firstAnswers?.state).toBe('reading');
  await act(async () => { await vi.waitFor(() => expect(useNeedsYouPush.getState().pushed).toBe(true)); });
  expect(fetchMock.mock.calls.map(([url]) => String(url))).toContain('/api/needs-you/feeds?list=1');
});
