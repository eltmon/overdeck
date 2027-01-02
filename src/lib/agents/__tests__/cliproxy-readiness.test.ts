/** PAN-8535: a tool on its own ChatGPT login does not need CLIProxy. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ ensure: vi.fn(async () => undefined) }));
vi.mock('../runtime-command.js', () => ({ getProviderAuthMode: async () => 'subscription' }));
vi.mock('../../openai-route.js', () => ({
  openAiRoute: async (_model: string, harness?: string) => ({ kind: harness === 'pi' ? 'own-login' : 'chatgpt' }),
}));
vi.mock('../../cliproxy.js', () => ({ ensureCliproxyForModel: mocks.ensure, isCliproxyRunning: async () => false }));

import { assertCliproxyReadyForModel } from '../cliproxy-readiness.js';

describe('assertCliproxyReadyForModel', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('asks nothing of CLIProxy for a tool on its own login', async () => {
    await expect(assertCliproxyReadyForModel('gpt-5.5', 'agent', 'pi')).resolves.toBeUndefined();
    expect(mocks.ensure).not.toHaveBeenCalled();
  });

  it('still refuses a launch through CLIProxy while it does not run', async () => {
    await expect(assertCliproxyReadyForModel('gpt-5.5', 'agent', 'claude-code')).rejects.toThrow('CLIProxyAPI sidecar is not running');
  });
});
