import { beforeEach, describe, expect, it, vi } from 'vitest';

const stops = vi.hoisted(() => ({
  freshness: vi.fn(),
  publisher: vi.fn(),
  telemetry: vi.fn(),
  rateLimited: vi.fn(),
  state: vi.fn(),
  stateFreshness: vi.fn(),
}));
const starts = vi.hoisted(() => ({
  freshness: vi.fn(),
  publisher: vi.fn(),
  telemetry: vi.fn(),
  rateLimited: vi.fn(),
  state: vi.fn(),
  stateFreshness: vi.fn(),
}));
const connection = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn(async () => undefined) }));
const socket = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn(async () => undefined) }));

vi.mock('../pr-webhook-freshness.js', () => ({
  startPrWebhookFreshness: starts.freshness.mockImplementation(() => stops.freshness),
}));
vi.mock('../github-quota.js', () => ({
  startGitHubQuotaPublisher: starts.publisher.mockImplementation(() => stops.publisher),
}));
vi.mock('../../../../lib/telemetry/github-quota-telemetry.js', () => ({
  startGitHubQuotaTelemetry: starts.telemetry.mockImplementation(() => stops.telemetry),
  registerGitHubRateLimitedTelemetry: starts.rateLimited.mockImplementation(() => stops.rateLimited),
}));

vi.mock('../github-state-service.js', () => ({
  startGitHubStateService: starts.state.mockImplementation(() => stops.state),
}));
const lookAtSleep = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../project-sleep.js', () => ({ lookAtSleep }));
const lookAtCheckPlans = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../check-plan-log.js', () => ({ lookAtCheckPlans }));
const openPulse = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn() }));
vi.mock('../open-project-pulse.js', () => ({ startOpenProjectPulse: openPulse.start.mockImplementation(() => openPulse.stop) }));
vi.mock('../pr-state-freshness.js', () => ({
  startPrStateFreshness: starts.stateFreshness.mockImplementation(() => stops.stateFreshness),
}));

vi.mock('../../../../lib/github-quota/connection.js', () => ({
  startGitHubConnection: connection.start.mockImplementation(() => connection.stop),
}));

vi.mock('../../github-socket.js', () => ({
  startGitHubSocket: socket.start.mockImplementation(async () => socket.stop),
}));

import { eventually } from '../../../../../tests/helpers/eventually.js';
import { startGitHubQuotaServices } from '../github-quota-services.js';

describe('startGitHubQuotaServices (PAN-6037)', () => {
  beforeEach(() => {
    for (const fn of [...Object.values(stops), ...Object.values(starts), ...Object.values(connection), ...Object.values(socket), ...Object.values(openPulse)]) fn.mockClear();
  });

  it('starts all six services and stops each once', async () => {
    const stop = startGitHubQuotaServices({ isPeerDashboard: false });
    for (const start of Object.values(starts)) expect(start).toHaveBeenCalledTimes(1);
    expect(starts.freshness).toHaveBeenCalledWith({ isPeerDashboard: false });
    expect(starts.state).toHaveBeenCalledWith({ isPeerDashboard: false }, { beforeStart: expect.any(Function) });
    // What rests (PAN-7684) and where work goes on (PAN-7683) is known before the first pulse.
    await (starts.state.mock.calls[0]![1] as { beforeStart: () => Promise<void> }).beforeStart();
    expect(lookAtSleep).toHaveBeenCalledTimes(1);
    expect(lookAtCheckPlans).toHaveBeenCalledTimes(1);
    expect(openPulse.start).toHaveBeenCalledTimes(1);
    expect(connection.start).toHaveBeenCalledTimes(1);
    expect(connection.stop).not.toHaveBeenCalled();
    stop();
    expect(openPulse.stop).toHaveBeenCalledTimes(1);
    expect(connection.stop).toHaveBeenCalledTimes(1);
    expect(socket.start).toHaveBeenCalledTimes(1);
    await eventually(() => { expect(socket.stop).toHaveBeenCalledTimes(1); });
    for (const fn of Object.values(stops)) expect(fn).toHaveBeenCalledTimes(1);
  });

  it('starts no publisher, quota telemetry, connection or socket on a peer dashboard', () => {
    const stop = startGitHubQuotaServices({ isPeerDashboard: true });
    expect(starts.publisher).not.toHaveBeenCalled();
    expect(starts.telemetry).not.toHaveBeenCalled();
    expect(connection.start).not.toHaveBeenCalled();
    expect(socket.start).not.toHaveBeenCalled();
    expect(openPulse.start).not.toHaveBeenCalled();
    expect(starts.freshness).toHaveBeenCalledWith({ isPeerDashboard: true });
    expect(starts.rateLimited).toHaveBeenCalledTimes(1);
    expect(starts.state).toHaveBeenCalledWith({ isPeerDashboard: true }, { beforeStart: expect.any(Function) });
    stop();
    expect(stops.freshness).toHaveBeenCalledTimes(1);
    expect(stops.rateLimited).toHaveBeenCalledTimes(1);
  });
});
