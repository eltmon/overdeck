import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eventually } from '../../../../tests/helpers/eventually.js';

const conversationMocks = vi.hoisted(() => ({
  getConversationById: vi.fn(() => null),
  getConversationByName: vi.fn(() => null),
}));

const forkMocks = vi.hoisted(() => ({
  forkConversationViaServer: vi.fn(),
  isForkResultInProgress: vi.fn(() => false),
}));

vi.mock('../../../lib/overdeck/conversations.js', () => conversationMocks);

vi.mock('../../../lib/conversations/current.js', () => ({
  resolveCurrentConversation: vi.fn(async () => null),
}));

vi.mock('../fork-client.js', () => ({
  forkConversationViaServer: forkMocks.forkConversationViaServer,
  ForkServerError: class ForkServerError extends Error {},
  isForkResultInProgress: forkMocks.isForkResultInProgress,
}));

const handoffStartMock = vi.fn();
vi.mock('../handoff-start.js', () => ({
  handoffStartCommand: (...args: unknown[]) => handoffStartMock(...args),
}));

// The shared per-harness resolver, not the claude-only sessionFilePath(): a
// kimi-code/codex/pi conversation has no claudeSessionId to build a path from.
const readsMocks = vi.hoisted(() => ({
  resolveSessionFile: vi.fn(async () => '/tmp/session.jsonl' as string | null),
}));
vi.mock('../../../lib/overdeck/conversation-reads.js', () => readsMocks);

// PAN-5464: pack groups expand against the pack catalog's cached packs.
const catalogMocks = vi.hoisted(() => ({ listPackCatalog: vi.fn(async () => [] as Array<{ id: string; cached: boolean }>) }));
vi.mock('../../../lib/skill-overrides/catalog.js', () => catalogMocks);
const groupMocks = vi.hoisted(() => ({ resolvePackGroup: vi.fn() }));
vi.mock('../../../lib/skill-packs/groups.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/skill-packs/groups.js')>()),
  resolvePackGroup: groupMocks.resolvePackGroup,
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    existsSync: vi.fn(() => true),
  };
});

describe('handoffCommand', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit');
    }) as never);
  });

  afterEach(() => {
    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('explains how to pass bare focus text for the current conversation', async () => {
    const { handoffCommand } = await import('../handoff.js');

    await expect(handoffCommand('Implement', ['PAN-1790'], {})).rejects.toThrow('process.exit');

    const output = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(output).toContain('Conversation not found: Implement');
    expect(output).toContain('If that was focus text for the current conversation');
    expect(output).toContain('pan handoff self "Implement PAN-1790"');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('intercepts "start" and delegates to handoffStartCommand (D11 fallback)', async () => {
    const { handoffCommand } = await import('../handoff.js');

    await handoffCommand('start', ['789'], {});

    expect(handoffStartMock).toHaveBeenCalledWith('789');
    expect(forkMocks.forkConversationViaServer).not.toHaveBeenCalled();
  });

  it('rejects "start" with no conv id and does not call handoffStartCommand', async () => {
    const { handoffCommand } = await import('../handoff.js');

    await expect(handoffCommand('start', [], {})).rejects.toThrow('process.exit');

    const output = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(output).toContain('Usage: pan handoff start <conv>');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(handoffStartMock).not.toHaveBeenCalled();
  });

  it('hands off a kimi-code conversation, which has no claudeSessionId', async () => {
    readsMocks.resolveSessionFile.mockResolvedValue('/home/u/.kimi-code/sessions/wd_x/session_y/agents/main/wire.jsonl');
    const conv = {
      id: 1706,
      name: 'source-kimi',
      title: 'Kimi conversation',
      cwd: '/workspace',
      harness: 'kimi-code',
      claudeSessionId: null,
    };
    conversationMocks.getConversationById.mockReturnValue(conv);
    forkMocks.forkConversationViaServer.mockResolvedValue({
      id: 1712, name: 'new-conv', tmuxSession: 'conv-new', model: 'k3[1m]',
      harness: 'kimi-code', forkStatus: null, sessionAlive: true,
    });
    const { handoffCommand } = await import('../handoff.js');

    await handoffCommand('1706', ['carry', 'on'], {});

    expect(readsMocks.resolveSessionFile).toHaveBeenCalledWith(conv);
    expect(forkMocks.forkConversationViaServer).toHaveBeenCalled();
  });

  it('reports failure and exits non-zero when the fork pipeline failed instead of printing a conv id as if it launched (PAN-3860)', async () => {
    conversationMocks.getConversationById.mockReturnValue({
      id: 123,
      name: 'source-conv',
      title: 'Source conversation',
      cwd: '/workspace',
      claudeSessionId: 'session-id',
    });
    forkMocks.forkConversationViaServer.mockResolvedValue({
      id: 2743,
      name: 'conv-20260917-351b',
      tmuxSession: 'conv-20260917-351b',
      forkStatus: 'failed',
      forkError: 'Timed out waiting for tmux session conv-20260917-351b',
    });
    const { handoffCommand } = await import('../handoff.js');

    await expect(handoffCommand('123', ['ship', 'it'], {})).rejects.toThrow('process.exit');

    const output = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(output).toContain('Handoff failed: Timed out waiting for tmux session conv-20260917-351b');
    expect(output).not.toContain('Handoff forked conversation');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('reports still-in-progress and exits non-zero when the fork pipeline times out before spawning (PAN-3860)', async () => {
    conversationMocks.getConversationById.mockReturnValue({
      id: 123,
      name: 'source-conv',
      title: 'Source conversation',
      cwd: '/workspace',
      claudeSessionId: 'session-id',
    });
    forkMocks.forkConversationViaServer.mockResolvedValue({
      id: 2742,
      name: 'conv-20260917-ed92',
      tmuxSession: 'conv-20260917-ed92',
      forkStatus: 'handoff',
      timedOut: true,
      sessionAlive: false,
    });
    forkMocks.isForkResultInProgress.mockReturnValueOnce(true);
    const { handoffCommand } = await import('../handoff.js');

    await expect(handoffCommand('123', ['ship', 'it'], {})).rejects.toThrow('process.exit');

    const output = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(output).toContain('Handoff is still in progress');
    expect(output).not.toContain('Handoff forked conversation');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('prints an ignored notice for --harness and does not forward it to the fork server', async () => {
    conversationMocks.getConversationById.mockReturnValue({
      id: 123,
      name: 'source-conv',
      title: 'Source conversation',
      cwd: '/workspace',
      claudeSessionId: 'session-id',
    });
    forkMocks.forkConversationViaServer.mockResolvedValue({
      id: 456,
      name: 'new-conv',
      tmuxSession: 'conv-new',
      model: 'glm-5.2',
      harness: 'ohmypi',
      forkStatus: null,
      sessionAlive: true,
    });
    const { handoffCommand } = await import('../handoff.js');

    await handoffCommand('123', ['ship', 'it'], { model: 'glm-5.2', harness: 'claude-code' });

    const output = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(output).toContain('--harness is provider-default-only (PAN-1984); ignoring "claude-code".');
    expect(forkMocks.forkConversationViaServer).toHaveBeenCalledWith('source-conv', {
      model: 'glm-5.2',
      cwd: undefined,
      projectKey: undefined,
      forkMode: 'handoff',
      focus: 'ship it',
      handoffAuthor: 'external',
      handoffAuthorModel: undefined,
      onCreated: expect.any(Function),
    });
  });

  describe('the id before polling (PAN-6087)', () => {
    const source = { id: 123, name: 'source-conv', title: 'Source conversation', cwd: '/workspace', claudeSessionId: 'session-id' };
    const printed = () => logSpy.mock.calls.map((call) => call.join(' ')).join('\n');

    it('prints the id, the link and that it is still in progress while the fork is running', async () => {
      conversationMocks.getConversationById.mockReturnValue(source);
      forkMocks.forkConversationViaServer.mockImplementation((_name: string, opts: { onCreated: (conv: unknown) => void }) => {
        opts.onCreated({ id: 456, name: 'new-conv', tmuxSession: 'conv-new' });
        return new Promise(() => {});
      });
      const { handoffCommand } = await import('../handoff.js');

      void handoffCommand('123', ['ship', 'it'], {});

      await eventually(() => expect(printed()).toContain('Created conversation 456: https://overdeck.localhost/conv/456'));
      expect(printed()).toContain('Still in progress');
    });

    it("prints the server's refusal and exits 1", async () => {
      conversationMocks.getConversationById.mockReturnValue(source);
      const { ForkServerError } = await import('../fork-client.js');
      const refusal = 'Fork request rejected: A handoff of source-conv into /workspace with the same focus is still in progress: conversation 456 (new-conv).';
      forkMocks.forkConversationViaServer.mockRejectedValue(new ForkServerError(refusal));
      const { handoffCommand } = await import('../handoff.js');

      await expect(handoffCommand('123', ['ship', 'it'], {})).rejects.toThrow('process.exit');

      expect(printed()).toContain(refusal);
      expect(printed()).not.toContain('Created conversation');
      expect(exitSpy).toHaveBeenCalledWith(1);
    });
  });

  it('forwards --title as the new conversation title and echoes it', async () => {
    conversationMocks.getConversationById.mockReturnValue({
      id: 123,
      name: 'source-conv',
      title: 'Source conversation',
      cwd: '/workspace',
      claudeSessionId: 'session-id',
    });
    forkMocks.forkConversationViaServer.mockResolvedValue({
      id: 456,
      name: 'new-conv',
      tmuxSession: 'conv-new',
      model: 'claude-sonnet-5',
      harness: 'claude-code',
      forkStatus: null,
      sessionAlive: true,
    });
    const { handoffCommand } = await import('../handoff.js');

    await handoffCommand('123', ['wire', 'it'], { title: 'Checkout webhook repair' });

    const output = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(output).toContain('Title: Checkout webhook repair (--title)');
    expect(forkMocks.forkConversationViaServer).toHaveBeenCalledWith(
      'source-conv',
      expect.objectContaining({ title: 'Checkout webhook repair', focus: 'wire it' }),
    );
  });

  it('sends no title when --title is blank, letting the server pick the default', async () => {
    conversationMocks.getConversationById.mockReturnValue({
      id: 123,
      name: 'source-conv',
      title: 'Source conversation',
      cwd: '/workspace',
      claudeSessionId: 'session-id',
    });
    forkMocks.forkConversationViaServer.mockResolvedValue({
      id: 456,
      name: 'new-conv',
      tmuxSession: 'conv-new',
      model: 'claude-sonnet-5',
      harness: 'claude-code',
      forkStatus: null,
      sessionAlive: true,
    });
    const { handoffCommand } = await import('../handoff.js');

    await handoffCommand('123', [], { title: '   ' });

    expect(forkMocks.forkConversationViaServer).toHaveBeenCalledWith(
      'source-conv',
      expect.objectContaining({ title: undefined }),
    );
  });

  it('forwards --effort to the fork server and prints it (PAN-4254)', async () => {
    conversationMocks.getConversationById.mockReturnValue({
      id: 123,
      name: 'source-conv',
      title: 'Source conversation',
      cwd: '/workspace',
      claudeSessionId: 'session-id',
    });
    forkMocks.forkConversationViaServer.mockResolvedValue({
      id: 456,
      name: 'new-conv',
      tmuxSession: 'conv-new',
      model: 'claude-sonnet-5',
      effort: 'low',
      harness: 'claude-code',
      forkStatus: null,
      sessionAlive: true,
    });
    const { handoffCommand } = await import('../handoff.js');

    await handoffCommand('123', [], { effort: 'low' });

    const output = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(output).toContain('Effort: low');
    expect(forkMocks.forkConversationViaServer).toHaveBeenCalledWith(
      'source-conv',
      expect.objectContaining({ effort: 'low' }),
    );
  });

  it('sends no effort without --effort, letting the server inherit the source effort (PAN-4254)', async () => {
    conversationMocks.getConversationById.mockReturnValue({
      id: 123,
      name: 'source-conv',
      title: 'Source conversation',
      cwd: '/workspace',
      claudeSessionId: 'session-id',
    });
    forkMocks.forkConversationViaServer.mockResolvedValue({
      id: 456,
      name: 'new-conv',
      tmuxSession: 'conv-new',
      model: 'claude-sonnet-5',
      effort: null,
      harness: 'claude-code',
      forkStatus: null,
      sessionAlive: true,
    });
    const { handoffCommand } = await import('../handoff.js');

    await handoffCommand('123', [], {});

    const output = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(output).toContain('Effort: default');
    expect(forkMocks.forkConversationViaServer).toHaveBeenCalledWith(
      'source-conv',
      expect.objectContaining({ effort: undefined }),
    );
  });

  it('validates and forwards --issue to the fork server', async () => {
    conversationMocks.getConversationById.mockReturnValue({
      id: 123,
      name: 'source-conv',
      title: 'Source conversation',
      cwd: '/workspace',
      claudeSessionId: 'session-id',
    });
    forkMocks.forkConversationViaServer.mockResolvedValue({
      id: 789,
      name: 'new-conv',
      tmuxSession: 'conv-new',
      sessionAlive: true,
    });
    const { handoffCommand } = await import('../handoff.js');

    await handoffCommand('123', ['continue'], { issue: 'PAN-9004' });

    expect(forkMocks.forkConversationViaServer).toHaveBeenCalledWith(
      'source-conv',
      expect.objectContaining({ issueId: 'PAN-9004', focus: 'continue' }),
    );
  });

  it('forwards --project to the fork server and prints the canonical project key', async () => {
    conversationMocks.getConversationById.mockReturnValue({
      id: 123,
      name: 'source-conv',
      title: 'Source conversation',
      cwd: '/workspace',
      claudeSessionId: 'session-id',
    });
    forkMocks.forkConversationViaServer.mockResolvedValue({
      id: 789,
      name: 'new-conv',
      tmuxSession: 'conv-new',
      projectKey: 'mind-your-now',
      sessionAlive: true,
    });
    const { handoffCommand } = await import('../handoff.js');

    await handoffCommand('123', ['continue'], { project: 'Mind Your Now' });

    expect(forkMocks.forkConversationViaServer).toHaveBeenCalledWith(
      'source-conv',
      expect.objectContaining({ projectKey: 'Mind Your Now', focus: 'continue' }),
    );
    const output = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(output).toContain('Project: mind-your-now');
  });

  it('forwards --role to the fork server and prints it (PAN-3921)', async () => {
    conversationMocks.getConversationById.mockReturnValue({
      id: 123,
      name: 'source-conv',
      title: 'Source conversation',
      cwd: '/workspace',
      claudeSessionId: 'session-id',
    });
    forkMocks.forkConversationViaServer.mockResolvedValue({
      id: 789,
      name: 'new-conv',
      tmuxSession: 'conv-new',
      sessionAlive: true,
    });
    const { handoffCommand } = await import('../handoff.js');

    await handoffCommand('123', ['review the PR'], { issue: 'PAN-1', role: 'review' });

    expect(forkMocks.forkConversationViaServer).toHaveBeenCalledWith(
      'source-conv',
      expect.objectContaining({ issueId: 'PAN-1', role: 'review' }),
    );
    const output = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(output).toContain('Role: review');
  });

  it('sends no role without --role (PAN-3921)', async () => {
    conversationMocks.getConversationById.mockReturnValue({
      id: 123,
      name: 'source-conv',
      title: 'Source conversation',
      cwd: '/workspace',
      claudeSessionId: 'session-id',
    });
    forkMocks.forkConversationViaServer.mockResolvedValue({
      id: 789,
      name: 'new-conv',
      tmuxSession: 'conv-new',
      sessionAlive: true,
    });
    const { handoffCommand } = await import('../handoff.js');

    await handoffCommand('123', ['continue'], { issue: 'PAN-1' });

    const opts = forkMocks.forkConversationViaServer.mock.calls[0]![1] as Record<string, unknown>;
    expect(opts).not.toHaveProperty('role');
  });

  it('rejects an invalid --role and does not fork (PAN-3921)', async () => {
    conversationMocks.getConversationById.mockReturnValue({
      id: 123,
      name: 'source-conv',
      title: 'Source conversation',
      cwd: '/workspace',
      claudeSessionId: 'session-id',
    });
    const { handoffCommand } = await import('../handoff.js');

    await expect(handoffCommand('123', [], { role: 'bogus' })).rejects.toThrow('process.exit');

    const output = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(output).toContain('Invalid --role: bogus. Expected one of conversation, work, review, test, plan.');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(forkMocks.forkConversationViaServer).not.toHaveBeenCalled();
  });

  it('rejects an invalid --issue and does not fork', async () => {
    conversationMocks.getConversationById.mockReturnValue({
      id: 123,
      name: 'source-conv',
      title: 'Source conversation',
      cwd: '/workspace',
      claudeSessionId: 'session-id',
    });
    const { handoffCommand } = await import('../handoff.js');

    await expect(handoffCommand('123', [], { issue: 'not-an-issue' })).rejects.toThrow('process.exit');

    const output = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(output).toContain('Invalid --issue: not-an-issue. Expected an issue ID like PAN-123.');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(forkMocks.forkConversationViaServer).not.toHaveBeenCalled();
  });

  it('prints the issue association returned by the fork server', async () => {
    conversationMocks.getConversationById.mockReturnValue({
      id: 123,
      name: 'source-conv',
      title: 'Source conversation',
      cwd: '/workspace',
      claudeSessionId: 'session-id',
    });
    forkMocks.forkConversationViaServer.mockResolvedValue({
      id: 789,
      name: 'new-conv',
      tmuxSession: 'conv-new',
      issueId: 'PAN-9005',
      sessionAlive: true,
    });
    const { handoffCommand } = await import('../handoff.js');

    await handoffCommand('123', [], {});

    const output = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(output).toContain('Issue: PAN-9005');
  });

  it('forwards --skill and --pack to the server', async () => {
    conversationMocks.getConversationById.mockReturnValue({
      id: 123,
      name: 'source-conv',
      title: 'Source conversation',
      cwd: '/workspace',
      claudeSessionId: 'session-id',
    });
    forkMocks.forkConversationViaServer.mockResolvedValue({
      id: 789,
      name: 'new-conv',
      tmuxSession: 'conv-new',
      sessionAlive: true,
    });
    const { handoffCommand } = await import('../handoff.js');

    await handoffCommand('123', ['continue'], { model: 'claude-opus-5-5', effort: 'high', skill: ['grilling'], pack: ['mattpocock'] });

    expect(forkMocks.forkConversationViaServer).toHaveBeenCalledWith(
      'source-conv',
      expect.objectContaining({ model: 'claude-opus-5-5', effort: 'high', skills: ['grilling'], packs: ['mattpocock'] }),
    );
    const output = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(output).toContain('Skills: grilling');
    expect(output).toContain('Packs: mattpocock');
  });

  describe('--group (PAN-5464)', () => {
    beforeEach(async () => {
      const { PackGroupError } = await import('../../../lib/skill-packs/groups.js');
      groupMocks.resolvePackGroup.mockImplementation(async (name: string) => {
        if (name === 'video') return ['remotion', 'hyperframes', 'openmontage', 'video-use'];
        throw new PackGroupError(`unknown pack group: ${name} (known: video)`);
      });
      conversationMocks.getConversationById.mockReturnValue({
        id: 123, name: 'source-conv', title: 'Source conversation', cwd: '/workspace', claudeSessionId: 'session-id',
      });
      forkMocks.forkConversationViaServer.mockResolvedValue({ id: 789, name: 'new-conv', tmuxSession: 'conv-new', sessionAlive: true });
    });

    it('sends only the cached members and says how to add or sync each other member', async () => {
      catalogMocks.listPackCatalog.mockResolvedValue([
        { id: 'remotion', cached: true },
        { id: 'hyperframes', cached: false },
        { id: 'mattpocock', cached: true },
      ]);
      const { handoffCommand } = await import('../handoff.js');

      await handoffCommand('123', ['continue'], { group: ['video'], pack: ['mattpocock', 'remotion'] });

      expect(forkMocks.forkConversationViaServer).toHaveBeenCalledWith(
        'source-conv',
        expect.objectContaining({ packs: ['mattpocock', 'remotion'] }),
      );
      const output = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
      expect(output.split('skipped ')).toHaveLength(4);
      expect(output).toContain('skipped hyperframes: not cached (pan skills pack sync hyperframes)');
      for (const id of ['openmontage', 'video-use']) {
        expect(output).toContain(`skipped ${id}: not added (pan skills pack add --group video)`);
      }
    });

    it('skips an npm package pack the project has not confirmed (PAN-7837)', async () => {
      const pack = (id: string, confirmed?: string[]) => ({ id, cached: true, ...(confirmed ? { confirmed } : {}) });
      catalogMocks.listPackCatalog.mockResolvedValue([pack('remotion'), pack('hyperframes', []), pack('openmontage', ['a1'])]);
      const { handoffCommand } = await import('../handoff.js');

      await handoffCommand('123', [], { group: ['video'] });

      expect(forkMocks.forkConversationViaServer).toHaveBeenCalledWith('source-conv', expect.objectContaining({ packs: ['remotion', 'openmontage'] }));
      const output = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
      expect(output).toContain('skipped hyperframes: not confirmed for this project (pan skills pack add hyperframes --project <key>)');
    });

    it('sends one pack when only remotion is cached', async () => {
      catalogMocks.listPackCatalog.mockResolvedValue([{ id: 'remotion', cached: true }]);
      const { handoffCommand } = await import('../handoff.js');

      await handoffCommand('123', [], { group: ['video'] });

      expect(forkMocks.forkConversationViaServer).toHaveBeenCalledWith('source-conv', expect.objectContaining({ packs: ['remotion'] }));
    });

    it('exits 1 on an unknown group without forking', async () => {
      const { handoffCommand } = await import('../handoff.js');

      await expect(handoffCommand('123', [], { group: ['nope'] })).rejects.toThrow('process.exit');

      const output = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
      expect(output).toContain('unknown pack group: nope');
      expect(forkMocks.forkConversationViaServer).not.toHaveBeenCalled();
    });
  });

  it('forwards --hold and prints the start hint', async () => {
    conversationMocks.getConversationById.mockReturnValue({
      id: 123,
      name: 'source-conv',
      title: 'Source conversation',
      cwd: '/workspace',
      claudeSessionId: 'session-id',
    });
    forkMocks.forkConversationViaServer.mockResolvedValue({
      id: 789,
      name: 'new-conv',
      tmuxSession: 'conv-new',
      forkStatus: null,
      sessionAlive: true,
    });
    const { handoffCommand } = await import('../handoff.js');

    await handoffCommand('123', ['continue'], { hold: true });

    expect(forkMocks.forkConversationViaServer).toHaveBeenCalledWith(
      'source-conv',
      expect.objectContaining({ hold: true }),
    );
    const output = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(output).toContain('Held: the kickoff was not sent.');
    expect(output).toContain('pan handoff start 789');
  });

  it('annotates an explicit --issue in the handoff output', async () => {
    conversationMocks.getConversationById.mockReturnValue({
      id: 123,
      name: 'source-conv',
      title: 'Source conversation',
      cwd: '/workspace',
      claudeSessionId: 'session-id',
    });
    forkMocks.forkConversationViaServer.mockResolvedValue({
      id: 789,
      name: 'new-conv',
      tmuxSession: 'conv-new',
      issueId: 'PAN-9004',
      sessionAlive: true,
    });
    const { handoffCommand } = await import('../handoff.js');

    await handoffCommand('123', [], { issue: 'PAN-9004' });

    const output = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(output).toContain('Issue: PAN-9004 (from --issue)');
  });

  describe('Author model line (PAN-7121)', () => {
    beforeEach(() => {
      conversationMocks.getConversationByName.mockReturnValue({
        id: 7, name: 'src', title: 'Source', cwd: '/workspace', claudeSessionId: 'session-id',
      });
    });

    async function authorLine(from: 'request' | 'setting' | 'source-conversation', forkStatus: string | null = null): Promise<string> {
      forkMocks.forkConversationViaServer.mockResolvedValue({
        id: 9, name: 'n', tmuxSession: 'conv-n', forkStatus,
        ...(forkStatus === 'failed' ? { forkError: 'spawn failed' } : {}),
        handoffAuthorModel: { model: 'claude-opus-5-5', from },
      });
      const { handoffCommand } = await import('../handoff.js');
      await handoffCommand('src', ['carry', 'on'], {}).catch(() => undefined);
      const output = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
      return output.split('\n').find((line) => line.includes('Author model:')) ?? '';
    }

    it('names the source conversation model and how to change it', async () => {
      expect(await authorLine('source-conversation')).toContain(
        "Author model: claude-opus-5-5 (the source conversation's model; set conversations.handoff_author_model or pass --author-model to change it)",
      );
    });

    it('names --author-model for a requested model', async () => {
      expect(await authorLine('request')).toContain('Author model: claude-opus-5-5 (--author-model)');
    });

    it('names the setting for a configured model', async () => {
      expect(await authorLine('setting')).toContain('Author model: claude-opus-5-5 (conversations.handoff_author_model)');
    });

    it('still prints the line when the handoff failed after it was accepted', async () => {
      expect(await authorLine('source-conversation', 'failed')).toContain('Author model: claude-opus-5-5');
      const output = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
      expect(output).toContain('Handoff failed: spawn failed');
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('says no conversation was kept when the server removed the row', async () => {
      forkMocks.forkConversationViaServer.mockResolvedValue({
        id: 9, name: 'n', tmuxSession: 'conv-n', forkStatus: 'failed', forkError: 'spawn failed', removed: true,
      });
      const { handoffCommand } = await import('../handoff.js');
      await expect(handoffCommand('src', ['carry', 'on'], {})).rejects.toThrow('process.exit');
      const output = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
      expect(output).toContain('Handoff failed: spawn failed');
      expect(output).toContain('No conversation was kept.');
      expect(output).not.toContain('Conv ID:');
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('prints no line for --fresh', async () => {
      forkMocks.forkConversationViaServer.mockResolvedValue({ id: 9, name: 'n', tmuxSession: 'conv-n', forkStatus: null });
      const { handoffCommand } = await import('../handoff.js');
      await handoffCommand('src', ['start', 'a', 'fort'], { fresh: true });
      const output = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
      expect(output).not.toContain('Author model:');
    });
  });

  describe('--fresh (PAN-4565)', () => {
    beforeEach(() => {
      conversationMocks.getConversationByName.mockReturnValue({
        id: 7, name: 'src', title: 'Zomboid', cwd: '/workspace', claudeSessionId: 'session-id',
      });
      forkMocks.forkConversationViaServer.mockResolvedValue({
        id: 9, name: 'n', tmuxSession: 'conv-n', forkStatus: null,
      });
    });

    it('sends fresh with no model or cwd', async () => {
      const { handoffCommand } = await import('../handoff.js');

      await handoffCommand('src', ['start', 'a', 'fort'], { fresh: true });

      expect(forkMocks.forkConversationViaServer).toHaveBeenCalledWith(
        'src',
        expect.objectContaining({
          forkMode: 'handoff',
          fresh: true,
          model: undefined,
          cwd: undefined,
          focus: 'start a fort',
        }),
      );
      const call = forkMocks.forkConversationViaServer.mock.calls[0]?.[1] as Record<string, unknown>;
      expect(call).not.toHaveProperty('handoffAuthor');
      const output = logSpy.mock.calls.map((callArgs) => callArgs.join(' ')).join('\n');
      expect(output).toContain('Started fresh conversation n (no parent link)');
    });

    it('sends fresh with --model and --cwd', async () => {
      const { handoffCommand } = await import('../handoff.js');

      await handoffCommand('src', ['start', 'a', 'fort'], { fresh: true, model: 'claude-haiku-4-5', cwd: '/home/you/Projects/df-wt' });

      expect(forkMocks.forkConversationViaServer).toHaveBeenCalledWith(
        'src',
        expect.objectContaining({ model: 'claude-haiku-4-5', cwd: '/home/you/Projects/df-wt' }),
      );
    });

    it('skips the session-file check', async () => {
      readsMocks.resolveSessionFile.mockResolvedValue(null);
      const { handoffCommand } = await import('../handoff.js');

      await handoffCommand('src', ['start', 'a', 'fort'], { fresh: true });

      expect(readsMocks.resolveSessionFile).not.toHaveBeenCalled();
      expect(forkMocks.forkConversationViaServer).toHaveBeenCalled();
    });

    it('refuses --author source', async () => {
      const { handoffCommand } = await import('../handoff.js');

      await expect(handoffCommand('src', ['start', 'a', 'fort'], { fresh: true, author: 'source' })).rejects.toThrow('process.exit');

      const output = logSpy.mock.calls.map((callArgs) => callArgs.join(' ')).join('\n');
      expect(output).toContain('--fresh authors no handoff document; drop --author/--author-model');
      expect(forkMocks.forkConversationViaServer).not.toHaveBeenCalled();
    });

    it('refuses --author-model', async () => {
      const { handoffCommand } = await import('../handoff.js');

      await expect(handoffCommand('src', ['start', 'a', 'fort'], { fresh: true, authorModel: 'claude-opus-5-5' })).rejects.toThrow('process.exit');

      const output = logSpy.mock.calls.map((callArgs) => callArgs.join(' ')).join('\n');
      expect(output).toContain('--fresh authors no handoff document; drop --author/--author-model');
      expect(forkMocks.forkConversationViaServer).not.toHaveBeenCalled();
    });

    it('refuses --hold without focus', async () => {
      const { handoffCommand } = await import('../handoff.js');

      await expect(handoffCommand('src', [], { fresh: true, hold: true })).rejects.toThrow('process.exit');

      const output = logSpy.mock.calls.map((callArgs) => callArgs.join(' ')).join('\n');
      expect(output).toContain('fresh with hold needs focus text: there is nothing to hold');
      expect(forkMocks.forkConversationViaServer).not.toHaveBeenCalled();
    });
  });
});
