import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ForkModal } from '../ForkModal';
import type { Conversation } from '../ConversationList';

vi.mock('posthog-js', () => ({
  default: { capture: vi.fn() },
}));

const handoffAuthors = vi.hoisted(() => ({ harnesses: undefined as string[] | undefined }));

vi.mock('@tanstack/react-query', () => ({
  useQuery: ({ queryKey }: { queryKey: string[] }) => ({
    data: queryKey[0] === 'handoff-authors'
      ? handoffAuthors.harnesses
      : [
        { key: 'source-key', name: 'Source Project', path: '/tmp/acp-source' },
        { key: 'target-key', name: 'Target Project', path: '/tmp/target' },
      ],
  }),
}));

vi.mock('../../chat/defaultConversationModel', () => ({
  getDefaultConversationModel: () => 'claude-sonnet-5',
  FALLBACK_DEFAULT_CONVERSATION_MODEL: 'claude-sonnet-5',
}));

type Rows = Array<{ provider: string; label: string; models: Array<{ id: string; label: string; provider: string; harness?: string }> }>;
const availableModels = vi.hoisted(() => ({
  handoffAuthorModel: undefined as string | undefined,
  groups: [] as unknown[],
  harnessPolicy: {} as Record<string, Record<string, { allowed: boolean }>>,
}));

const rowIds = (groups: Rows) => groups.flatMap((group) => group.models.map((row) => row.id)).join(',');

vi.mock('../../shared/ModelPicker', async () => ({
  ...await vi.importActual<typeof import('../../shared/ModelPicker')>('../../shared/ModelPicker'),
  ModelHarnessPicker: ({ modelLabel, model, groups, onModelChange }: { modelLabel: string; model: string; groups: Rows; onModelChange: (model: string) => void }) => (
    <button type="button" data-model={model} data-rows={rowIds(groups)} onClick={() => onModelChange('gpt-5.6-sol')}>{modelLabel}</button>
  ),
  ModelSelect: ({ value, groups }: { value: string; groups: Rows }) => <div data-testid="model-select" data-model={value} data-rows={rowIds(groups)} />,
  useAvailableModels: () => ({
    groups: availableModels.groups,
    compactionModel: 'claude-haiku-4-5-20251001',
    ...(availableModels.handoffAuthorModel ? { handoffAuthorModel: availableModels.handoffAuthorModel } : {}),
    harnessPolicy: availableModels.harnessPolicy,
  }),
}));

const ACP_CONVERSATION: Conversation = {
  id: 1,
  name: 'ACP source',
  tmuxSession: 'conv-acp-source',
  status: 'active',
  cwd: '/tmp/acp-source',
  issueId: null,
  createdAt: '2026-07-18T00:00:00.000Z',
  endedAt: null,
  lastAttachedAt: null,
  sessionAlive: true,
  model: 'kimi-for-coding',
  harness: 'acp',
};

describe('ForkModal Prime Agent source capabilities (PAN-3668)', () => {
  it('hides Exact copy for a prime-agent source and falls back to a summary', () => {
    render(
      <ForkModal
        conversation={{ ...ACP_CONVERSATION, name: 'Prime source', tmuxSession: 'conv-prime-source', model: 'gpt-5.5', harness: 'prime-agent' }}
        initialMode="plain"
        onConfirm={vi.fn()}
        onClose={vi.fn()}
        isPending={false}
      />,
    );

    expect(screen.queryByText('Exact copy')).not.toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Fresh summary/ })).toBeChecked();
  });

  it('hides Exact copy for an antigravity source and falls back to a summary (PAN-5587)', () => {
    render(
      <ForkModal
        conversation={{ ...ACP_CONVERSATION, name: 'Antigravity source', tmuxSession: 'conv-agy-source', model: 'gemini-4-argon', harness: 'antigravity' }}
        initialMode="plain"
        onConfirm={vi.fn()}
        onClose={vi.fn()}
        isPending={false}
      />,
    );

    expect(screen.queryByText('Exact copy')).not.toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Fresh summary/ })).toBeChecked();
  });
});

describe('ForkModal ACP source capabilities', () => {
  it('hides Exact copy and falls back to a summary when plain mode was requested', () => {
    const onConfirm = vi.fn();

    render(
      <ForkModal
        conversation={ACP_CONVERSATION}
        initialMode="plain"
        onConfirm={onConfirm}
        onClose={vi.fn()}
        isPending={false}
      />,
    );

    expect(screen.queryByText('Exact copy')).not.toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Fresh summary/ })).toBeChecked();
    expect(screen.getByRole('combobox', { name: 'Project' })).toHaveValue('');
    expect(screen.getByRole('option', { name: 'Same as source (Source Project)' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    expect(onConfirm).toHaveBeenCalledWith(
      ACP_CONVERSATION,
      'kimi-for-coding',
      'claude-haiku-4-5-20251001',
      'summary',
      false,
      false,
      'Summary Fork: ACP source',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    );
  });

  it('omits hidden harness overrides when the launch model changes', () => {
    const onConfirm = vi.fn();
    const claudeConversation: Conversation = {
      ...ACP_CONVERSATION,
      name: 'Claude source',
      model: 'claude-sonnet-5',
      harness: 'claude-code',
    };

    render(
      <ForkModal
        conversation={claudeConversation}
        onConfirm={onConfirm}
        onClose={vi.fn()}
        isPending={false}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Launch model' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    expect(onConfirm).toHaveBeenCalledOnce();
    expect(onConfirm.mock.calls[0][1]).toBe('gpt-5.6-sol');
    expect(onConfirm.mock.calls[0][7]).toBeUndefined();
    expect(onConfirm.mock.calls[0][8]).toBeUndefined();
    expect(onConfirm.mock.calls[0][12]).toBeUndefined();
  });

  it('keeps the required Claude Code harness for exact-copy forks', () => {
    const onConfirm = vi.fn();
    const claudeConversation: Conversation = {
      ...ACP_CONVERSATION,
      name: 'Claude source',
      model: 'claude-sonnet-5',
      harness: 'claude-code',
    };

    render(
      <ForkModal
        conversation={claudeConversation}
        initialMode="plain"
        onConfirm={onConfirm}
        onClose={vi.fn()}
        isPending={false}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    expect(onConfirm.mock.calls[0][3]).toBe('plain');
    expect(onConfirm.mock.calls[0][7]).toBe('claude-code');
  });

  it('sends the selected registered project yaml key', () => {
    const onConfirm = vi.fn();

    render(
      <ForkModal
        conversation={ACP_CONVERSATION}
        onConfirm={onConfirm}
        onClose={vi.fn()}
        isPending={false}
      />,
    );

    fireEvent.change(screen.getByRole('combobox', { name: 'Project' }), {
      target: { value: 'target-key' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    expect(onConfirm).toHaveBeenCalledOnce();
    expect(onConfirm.mock.calls[0][13]).toBe('target-key');
  });

  it('submits parsed skills, packs and hold for a handoff (PAN-4499 WI-9)', () => {
    const onConfirm = vi.fn();

    render(
      <ForkModal
        conversation={ACP_CONVERSATION}
        initialMode="handoff"
        initialFocus="continue the work --skill grilling --pack mattpocock --hold"
        onConfirm={onConfirm}
        onClose={vi.fn()}
        isPending={false}
      />,
    );

    expect(screen.getByLabelText('Focus (optional)')).toHaveValue('continue the work');
    expect(screen.getByText('Skill: grilling')).toBeInTheDocument();
    expect(screen.getByText('Pack: mattpocock')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Hold — start it myself' })).toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    expect(onConfirm).toHaveBeenCalledOnce();
    expect(onConfirm.mock.calls[0][9]).toBe('continue the work');
    expect(onConfirm.mock.calls[0][14]).toEqual({ skills: ['grilling'], packs: ['mattpocock'], hold: true });
  });
});

describe('ForkModal handoff author model (PAN-7121)', () => {
  function renderHandoff() {
    const onConfirm = vi.fn();
    render(
      <ForkModal
        conversation={ACP_CONVERSATION}
        initialMode="handoff"
        onConfirm={onConfirm}
        onClose={vi.fn()}
        isPending={false}
      />,
    );
    return onConfirm;
  }

  afterEach(() => { availableModels.handoffAuthorModel = undefined; });

  it('an untouched dialog sends no author model', () => {
    const onConfirm = renderHandoff();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onConfirm.mock.calls[0][10]).toBe('external');
    expect(onConfirm.mock.calls[0][11]).toBeUndefined();
  });

  it('sends a picked author model and leaves the summary model alone', () => {
    const onConfirm = renderHandoff();
    fireEvent.click(screen.getByRole('button', { name: 'Authoring model' }));
    expect(screen.getByText('Picked for this handoff.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onConfirm.mock.calls[0][11]).toBe('gpt-5.6-sol');
    expect(onConfirm.mock.calls[0][2]).toBe('claude-haiku-4-5-20251001');
  });

  it('shows the setting when one is configured', () => {
    availableModels.handoffAuthorModel = 'claude-sonnet-5-5';
    renderHandoff();
    expect(screen.getByRole('button', { name: 'Authoring model' })).toHaveAttribute('data-model', 'claude-sonnet-5-5');
    expect(screen.getByText('Your Handoff author model from Settings.')).toBeInTheDocument();
  });

  it("shows the conversation's own model without a setting, and says so", () => {
    renderHandoff();
    expect(screen.getByRole('button', { name: 'Authoring model' })).toHaveAttribute('data-model', 'kimi-for-coding');
    expect(screen.getByText(/This conversation's own model/)).toHaveTextContent('Set a default in Settings → Conversations → Handoff author model.');
  });
});

describe('ForkModal Gemini models (PAN-7431)', () => {
  const GEMINI_SOURCE: Conversation = { ...ACP_CONVERSATION, name: 'Gemini source', model: 'gemini-4-argon', harness: 'antigravity' };
  const CLAUDE_SOURCE: Conversation = { ...ACP_CONVERSATION, name: 'Claude source', model: 'claude-sonnet-5', harness: 'claude-code' };

  beforeEach(() => {
    availableModels.groups = [
      { provider: 'anthropic', label: 'Anthropic', models: [
        { id: 'claude-sonnet-5', label: 'Claude Sonnet 5', provider: 'anthropic' },
        { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 — Antigravity', provider: 'anthropic', harness: 'antigravity' },
      ] },
      { provider: 'google', label: 'Google', models: [{ id: 'gemini-4-argon', label: 'Gemini 4 Argon — Antigravity', provider: 'google', harness: 'antigravity' }] },
    ];
    availableModels.harnessPolicy = { 'gemini-4-argon': { 'claude-code': { allowed: false }, antigravity: { allowed: true } } };
  });
  afterEach(() => { availableModels.groups = []; availableModels.harnessPolicy = {}; });

  function renderFork(conversation: Conversation, props: { initialMode: 'summary' | 'handoff' | 'plain'; initialLaunchModel?: string }) {
    const onConfirm = vi.fn();
    render(<ForkModal conversation={conversation} onConfirm={onConfirm} onClose={vi.fn()} isPending={false} {...props} />);
    return onConfirm;
  }

  it('offers Gemini as a launch model but not as the summary model', () => {
    renderFork(CLAUDE_SOURCE, { initialMode: 'summary' });
    expect(screen.getByRole('button', { name: 'Launch model' })).toHaveAttribute('data-rows', 'claude-sonnet-5,claude-sonnet-5-5,gemini-4-argon');
    expect(screen.getByRole('button', { name: 'Summary model' })).toHaveAttribute('data-rows', 'claude-sonnet-5');
  });

  it('does not offer or show Gemini as the author model of a Gemini source, and says why', () => {
    renderFork(GEMINI_SOURCE, { initialMode: 'handoff' });
    const author = screen.getByRole('button', { name: 'Authoring model' });
    expect(author).toHaveAttribute('data-rows', 'claude-sonnet-5');
    expect(author).toHaveAttribute('data-model', 'Pick a model');
    expect(screen.getByText('Claude Code writes the document and cannot run gemini-4-argon. Pick another model.')).toBeInTheDocument();
  });

  it('an exact copy neither offers nor sends Gemini', () => {
    const onConfirm = renderFork(CLAUDE_SOURCE, { initialMode: 'plain', initialLaunchModel: 'gemini-4-argon' });
    expect(screen.getByTestId('model-select')).toHaveAttribute('data-rows', 'claude-sonnet-5');
    expect(screen.getByTestId('model-select')).toHaveAttribute('data-model', 'claude-sonnet-5');
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onConfirm.mock.calls[0][1]).toBe('claude-sonnet-5');
  });
});

describe('ForkModal fresh start (PAN-4565)', () => {
  it('checking Fresh start sends no author and fresh: true', () => {
    const onConfirm = vi.fn();

    render(
      <ForkModal
        conversation={ACP_CONVERSATION}
        initialMode="handoff"
        onConfirm={onConfirm}
        onClose={vi.fn()}
        isPending={false}
      />,
    );

    fireEvent.click(screen.getByRole('checkbox', { name: 'Fresh start — no summary, no parent link' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    expect(onConfirm).toHaveBeenCalledOnce();
    expect(onConfirm.mock.calls[0][3]).toBe('handoff');
    expect(onConfirm.mock.calls[0][10]).toBeUndefined();
    expect(onConfirm.mock.calls[0][11]).toBeUndefined();
    expect(onConfirm.mock.calls[0][14]).toEqual({ fresh: true });
  });

  it('renders the checkbox checked and the focus textarea trimmed from --fresh in the composer text', () => {
    render(
      <ForkModal
        conversation={ACP_CONVERSATION}
        initialMode="handoff"
        initialFocus="--fresh build a fort"
        onConfirm={vi.fn()}
        onClose={vi.fn()}
        isPending={false}
      />,
    );

    expect(screen.getByRole('checkbox', { name: 'Fresh start — no summary, no parent link' })).toBeChecked();
    expect(screen.getByLabelText('First message (optional)')).toHaveValue('build a fort');
  });

  it('hides the Authored by legend when Fresh start is checked', () => {
    render(
      <ForkModal
        conversation={ACP_CONVERSATION}
        initialMode="handoff"
        initialFocus="--fresh build a fort"
        onConfirm={vi.fn()}
        onClose={vi.fn()}
        isPending={false}
      />,
    );

    fireEvent.click(screen.getByText('Advanced options'));

    expect(screen.queryByText('Authored by')).not.toBeInTheDocument();
  });

  it('disables Continue when Fresh start + Hold have no first message', () => {
    render(
      <ForkModal
        conversation={ACP_CONVERSATION}
        initialMode="handoff"
        initialFocus="--fresh"
        onConfirm={vi.fn()}
        onClose={vi.fn()}
        isPending={false}
      />,
    );

    fireEvent.click(screen.getByRole('checkbox', { name: 'Hold — start it myself' }));

    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
  });
});

describe('ForkModal source-authored handoff (PAN-8473)', () => {
  afterEach(() => { handoffAuthors.harnesses = undefined; });

  function renderHandoff(harness: Conversation['harness'], onConfirm = vi.fn()) {
    render(
      <ForkModal
        conversation={{ ...ACP_CONVERSATION, model: 'gpt-5.5', harness }}
        initialMode="handoff"
        onConfirm={onConfirm}
        onClose={vi.fn()}
        isPending={false}
      />,
    );
    return { source: screen.getByRole('radio', { name: /Source agent/ }), onConfirm };
  }

  it('offers Source agent for a Codex source', () => {
    handoffAuthors.harnesses = ['claude-code', 'codex'];
    const { source, onConfirm } = renderHandoff('codex');

    expect(source).toBeEnabled();
    fireEvent.click(source);
    expect(source).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    expect(onConfirm.mock.calls[0][10]).toBe('source');
  });

  it('keeps Source agent off for a tool that is not in the list', () => {
    handoffAuthors.harnesses = ['claude-code', 'codex'];
    const { source } = renderHandoff('acp');

    expect(source).toBeDisabled();
    expect(screen.getByText('— not supported for acp sources')).toBeInTheDocument();
  });

  it('keeps Source agent off while the list is unknown', () => {
    const { source } = renderHandoff('codex');

    expect(source).toBeDisabled();
    expect(screen.getByText('— not known yet whether codex can do this')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /External session/ })).toBeChecked();
  });
});
