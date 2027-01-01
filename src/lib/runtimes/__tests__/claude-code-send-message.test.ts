import { Effect } from 'effect';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sendKeys = vi.hoisted(() => vi.fn());

vi.mock('../../tmux.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sessionExistsSync: () => true,
  sendKeys,
}));

import { getAgentDir } from '../../agents.js';
import { createClaudeCodeRuntime } from '../claude-code.js';

describe('Claude Code sendMessage (PAN-8371)', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-8371-send-'));
    vi.stubEnv('OVERDECK_HOME', home);
    sendKeys.mockReset().mockReturnValue(Effect.void);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('saves the sent text as a receipt, not as undelivered mail', async () => {
    await createClaudeCodeRuntime().sendMessage('agent-pan-8371', 'are you stuck?');

    expect(sendKeys).toHaveBeenCalledWith('agent-pan-8371', 'are you stuck?');
    const mailDir = join(getAgentDir('agent-pan-8371'), 'mail');
    expect(mailDir.startsWith(home)).toBe(true);
    const files = readdirSync(mailDir);
    expect(files).toEqual([expect.stringMatching(/^[^.]+\.delivered\.md$/)]);
    expect(readFileSync(join(mailDir, files[0]), 'utf8')).toContain('are you stuck?');
  });
});
