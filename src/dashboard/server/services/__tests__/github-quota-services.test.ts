import { beforeEach, describe, expect, it, vi } from 'vitest';

const stops = vi.hoisted(() => ({
  sampler: vi.fn(),
  freshness: vi.fn(),
  publisher: vi.fn(),
  telemetry: vi.fn(),
  rateLimited: vi.fn(),
  state: vi.fn(),
}));
const starts = vi.hoisted(() => ({
  sampler: vi.fn(),
  freshness: vi.fn(),
  publisher: vi.fn(),
  telemetry: vi.fn(),
  rateLimited: vi.fn(),
  state: vi.fn(),
}));

vi.mock('../../../../lib/github-quota/sampler.js', () => ({
  startGitHubQuotaSampler: starts.sampler.mockImplementation(() => stops.sampler),
}));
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

import { startGitHubQuotaServices } from '../github-quota-services.js';

describe('startGitHubQuotaServices (PAN-6037)', () => {
  beforeEach(() => {
    for (const fn of [...Object.values(stops), ...Object.values(starts)]) fn.mockClear();
  });

  it('starts all six services and stops each once', () => {
    const stop = startGitHubQuotaServices({ isPeerDashboard: false });
    for (const start of Object.values(starts)) expect(start).toHaveBeenCalledTimes(1);
    expect(starts.freshness).toHaveBeenCalledWith({ isPeerDashboard: false });
    expect(starts.state).toHaveBeenCalledWith({ isPeerDashboard: false });
    stop();
    for (const fn of Object.values(stops)) expect(fn).toHaveBeenCalledTimes(1);
  });

  it('starts no sampler, publisher or quota telemetry on a peer dashboard', () => {
    const stop = startGitHubQuotaServices({ isPeerDashboard: true });
    expect(starts.sampler).not.toHaveBeenCalled();
    expect(starts.publisher).not.toHaveBeenCalled();
    expect(starts.telemetry).not.toHaveBeenCalled();
    expect(starts.freshness).toHaveBeenCalledWith({ isPeerDashboard: true });
    expect(starts.rateLimited).toHaveBeenCalledTimes(1);
    expect(starts.state).toHaveBeenCalledWith({ isPeerDashboard: true });
    stop();
    expect(stops.freshness).toHaveBeenCalledTimes(1);
    expect(stops.rateLimited).toHaveBeenCalledTimes(1);
  });
});
