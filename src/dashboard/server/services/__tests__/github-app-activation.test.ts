import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const steps = vi.hoisted(() => ({
  startSmeeProcess: vi.fn(),
  isSmeeProcessRunning: vi.fn(() => false),
  resetAppBotLoginCache: vi.fn(),
  collectGitHubIdentities: vi.fn(async () => ({})),
  forgetWebhookSecret: vi.fn(),
}));
vi.mock('../../../../lib/smee.js', () => ({ startSmeeProcess: steps.startSmeeProcess, isSmeeProcessRunning: steps.isSmeeProcessRunning }));
vi.mock('../../../../lib/github-app.js', () => ({ resetAppBotLoginCache: steps.resetAppBotLoginCache }));
vi.mock('../../../../lib/github-repo-identity.js', () => ({ collectGitHubIdentities: steps.collectGitHubIdentities }));
vi.mock('../../routes/webhooks.js', () => ({ forgetWebhookSecret: steps.forgetWebhookSecret }));

import { activateGitHubApp } from '../github-app-activation.js';

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.clearAllMocks();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => { warn.mockRestore(); });

describe('activateGitHubApp', () => {
  it('starts the relay and clears what the process knew', async () => {
    await activateGitHubApp();
    expect(steps.forgetWebhookSecret).toHaveBeenCalledTimes(1);
    expect(steps.startSmeeProcess).toHaveBeenCalledTimes(1);
    expect(steps.resetAppBotLoginCache).toHaveBeenCalledTimes(1);
    expect(steps.collectGitHubIdentities).toHaveBeenCalledWith({ fresh: true });
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not start a second relay when it runs again for the installation', async () => {
    steps.isSmeeProcessRunning.mockReturnValueOnce(true);
    await activateGitHubApp();
    expect(steps.startSmeeProcess).not.toHaveBeenCalled();
    expect(steps.collectGitHubIdentities).toHaveBeenCalledTimes(1);
  });

  it('logs a relay that does not start and still clears the identity caches', async () => {
    steps.startSmeeProcess.mockImplementationOnce(() => { throw new Error('no relay binary'); });
    await activateGitHubApp();
    expect(warn).toHaveBeenCalledWith('[github-app] could not start the webhook relay: no relay binary');
    expect(steps.resetAppBotLoginCache).toHaveBeenCalledTimes(1);
    expect(steps.collectGitHubIdentities).toHaveBeenCalledWith({ fresh: true });
  });

  it('does not reject when the last step fails', async () => {
    steps.collectGitHubIdentities.mockRejectedValueOnce(new Error('gh is missing'));
    await expect(activateGitHubApp()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
