import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ForkModal } from '../ForkModal';
import type { Conversation } from '../ConversationList';

vi.mock('posthog-js', () => ({
  default: { capture: vi.fn() },
}));

vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({
    data: [
      { key: 'source-key', name: 'Source Project', path: '/tmp/acp-source' },
      { key: 'target-key', name: 'Target Project', path: '/tmp/target' },
    ],
  }),
}));

vi.mock('../../chat/defaultConversationModel', () => ({
  getDefaultConversationModel: () => 'claude-sonnet-5',
  FALLBACK_DEFAULT_CONVERSATION_MODEL: 'claude-sonnet-5',
}));

const availableModels = vi.hoisted(() => ({ handoffAuthorModel: undefined as string | undefined }));

vi.mock('../../shared/ModelPicker', () => ({
  ModelHarnessPicker: ({ modelLabel, model, onModelChange }: { modelLabel: string; model: string; onModelChange: (model: string) => void }) => (
    <button type="button" data-model={model} onClick={() => onModelChange('gpt-5.6-sol')}>{modelLabel}</button>
  ),
  ModelSelect: () => <div data-testid="model-select" />,
  useAvailableModels: () => ({
    groups: [],
    compactionModel: 'claude-haiku-4-5-20251001',
    ...(availableModels.handoffAuthorModel ? { handoffAuthorModel: availableModels.handoffAuthorModel } : {}),
    harnessPolicy: {},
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
    expect(screen.getByText("This conversation's own model. Set a default in Settings → Conversations.")).toBeInTheDocument();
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
