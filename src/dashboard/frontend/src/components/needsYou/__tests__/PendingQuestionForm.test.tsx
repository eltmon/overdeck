/**
 * PAN-6143 (WI-3, D-8) — the shared AskUserQuestion answer form.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useAskUserQuestionUiStore } from '../../../lib/askUserQuestionUiStore';
import { useAnswerDrafts } from '../../../lib/needsYou/answerDrafts';
import { PendingQuestionForm, type PendingQuestion } from '../PendingQuestionForm';

function question(toolUseId = 'tool-1', labels = ['Postgres', 'SQLite', 'MySQL']): PendingQuestion {
  return {
    toolUseId,
    askedAt: '2026-12-05T10:00:00.000Z',
    questions: [{ question: 'Which database?', options: labels.map((label) => ({ label })) }],
  } as PendingQuestion;
}

function okFetch() {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function lastCall(fetchMock: ReturnType<typeof vi.fn>): { url: string; body: unknown } {
  const [url, init] = fetchMock.mock.calls.at(-1) as unknown as [string, RequestInit];
  return { url, body: JSON.parse(String(init.body)) };
}

const agentTarget = { kind: 'agent' as const, id: 'agent-pan-1', harness: null };

beforeEach(() => {
  useAskUserQuestionUiStore.setState({ answeredToolUseIds: new Set() });
  useAnswerDrafts.setState({ questions: {}, plans: {} });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('PendingQuestionForm', () => {
  it.each(['phone', 'desk'] as const)('posts the clicked option through the agent transport (%s)', async (density) => {
    const fetchMock = okFetch();
    render(<PendingQuestionForm target={agentTarget} pending={question()} error={undefined} onError={vi.fn()} density={density} />);

    fireEvent.click(screen.getByRole('button', { name: /SQLite/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(lastCall(fetchMock)).toEqual({ url: '/api/agents/agent-pan-1/answer-question', body: expect.objectContaining({ answers: ['SQLite'] }) });
    expect(useAskUserQuestionUiStore.getState().answeredToolUseIds.has('tool-1')).toBe(true);
  });

  it('sends typed text instead of the selected option', async () => {
    const fetchMock = okFetch();
    render(<PendingQuestionForm target={agentTarget} pending={question()} error={undefined} onError={vi.fn()} density="desk" />);

    fireEvent.click(screen.getByRole('button', { name: /Postgres/ }));
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Use DuckDB' } });
    expect(screen.getByRole('button', { name: /Postgres/ }).getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(lastCall(fetchMock).body).toEqual(expect.objectContaining({ answers: ['Use DuckDB'] }));
  });

  it.each(['phone', 'desk'] as const)('renders no typed answer for a Codex approval (%s)', (density) => {
    render(<PendingQuestionForm target={agentTarget} pending={question('codex-approval:abc', ['Approve', 'Deny'])} error={undefined} onError={vi.fn()} density={density} />);

    expect(screen.queryByLabelText('Your answer')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Type an answer' })).toBeNull();
  });

  it('reports a failed post and un-marks the question', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'agent gone' }), { status: 500 })));
    const onError = vi.fn();
    render(<PendingQuestionForm target={agentTarget} pending={question()} error={undefined} onError={onError} density="desk" />);

    fireEvent.click(screen.getByRole('button', { name: /SQLite/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(onError).toHaveBeenLastCalledWith('tool-1', expect.stringContaining('agent gone')));
    expect(useAskUserQuestionUiStore.getState().answeredToolUseIds.has('tool-1')).toBe(false);
  });

  it('shows the error it is given', () => {
    render(<PendingQuestionForm target={agentTarget} pending={question()} error="Could not deliver" onError={vi.fn()} density="desk" />);
    expect(screen.getByRole('alert').textContent).toBe('Could not deliver');
  });

  it('selects the picked option in desk density', () => {
    const { rerender } = render(<PendingQuestionForm target={agentTarget} pending={question()} error={undefined} onError={vi.fn()} density="desk" pick={null} />);
    rerender(<PendingQuestionForm target={agentTarget} pending={question()} error={undefined} onError={vi.fn()} density="desk" pick={{ optionIndex: 1, nonce: 1 }} />);

    expect(screen.getByRole('button', { name: /SQLite/ }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: /Postgres/ }).getAttribute('aria-pressed')).toBe('false');
  });

  it('ignores a pick that was already there at mount', () => {
    render(<PendingQuestionForm target={agentTarget} pending={question()} error={undefined} onError={vi.fn()} density="desk" pick={{ optionIndex: 1, nonce: 1 }} />);
    // A pick already present at mount was made for another row.
    expect(screen.getByRole('button', { name: /SQLite/ }).getAttribute('aria-pressed')).toBe('false');
  });

  it('numbers the first question\'s options in desk density', () => {
    render(<PendingQuestionForm target={agentTarget} pending={question()} error={undefined} onError={vi.fn()} density="desk" />);
    expect(screen.getByRole('button', { name: /SQLite/ }).textContent).toContain('2');
  });

  it('focuses the typed answer when focusReplyNonce changes', () => {
    const { rerender } = render(<PendingQuestionForm target={agentTarget} pending={question()} error={undefined} onError={vi.fn()} density="desk" focusReplyNonce={0} />);
    rerender(<PendingQuestionForm target={agentTarget} pending={question()} error={undefined} onError={vi.fn()} density="desk" focusReplyNonce={1} />);
    expect(document.activeElement).toBe(screen.getByLabelText('Your answer'));
  });

  it('sends on a new sendNonce when complete, and calls onCannotSend when not', async () => {
    const fetchMock = okFetch();
    const onCannotSend = vi.fn();
    const props = { target: agentTarget, pending: question(), error: undefined, onError: vi.fn(), density: 'desk' as const, onCannotSend };
    const { rerender } = render(<PendingQuestionForm {...props} sendNonce={0} />);

    rerender(<PendingQuestionForm {...props} sendNonce={1} />);
    await waitFor(() => expect(onCannotSend).toHaveBeenCalledTimes(1));
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /MySQL/ }));
    rerender(<PendingQuestionForm {...props} sendNonce={2} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(lastCall(fetchMock).body).toEqual(expect.objectContaining({ answers: ['MySQL'] }));
  });

  it('answer-drafts.ac1: keeps the typed draft across the remount a refused send triggers', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'agent gone' }), { status: 500 })));
    const onError = vi.fn();
    const { unmount } = render(<PendingQuestionForm target={agentTarget} pending={question()} error={undefined} onError={onError} density="desk" />);

    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Use Postgres' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(onError).toHaveBeenLastCalledWith('tool-1', expect.stringContaining('agent gone')));
    // The failed-post un-mark would take the row out of the Needs-you list and
    // back in, remounting this form for the same toolUseId.
    unmount();

    render(<PendingQuestionForm target={agentTarget} pending={question()} error="agent gone" onError={onError} density="desk" />);
    expect(screen.getByLabelText('Your answer')).toHaveValue('Use Postgres');
    expect(screen.getByRole('alert').textContent).toBe('agent gone');
  });

  it('answer-drafts.ac2: clears the draft once the send succeeds', async () => {
    const fetchMock = okFetch();
    render(<PendingQuestionForm target={agentTarget} pending={question()} error={undefined} onError={vi.fn()} density="desk" />);

    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Use Postgres' } });
    expect(useAnswerDrafts.getState().questions['tool-1']?.customText).toBe('Use Postgres');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await waitFor(() => expect(useAnswerDrafts.getState().questions['tool-1']).toBeUndefined());
  });

  it('answer-drafts.ac3: drops the "(R)" key hint when keyHints is false', () => {
    const { rerender } = render(<PendingQuestionForm target={agentTarget} pending={question()} error={undefined} onError={vi.fn()} density="desk" />);
    expect(screen.getByLabelText('Your answer')).toHaveAttribute('placeholder', 'Or type your own answer (R)');

    rerender(<PendingQuestionForm target={agentTarget} pending={question()} error={undefined} onError={vi.fn()} density="desk" keyHints={false} />);
    expect(screen.getByLabelText('Your answer')).toHaveAttribute('placeholder', 'Or type your own answer');
  });

  it('CodeRabbit: phone density shows a restored typed draft immediately, not behind "Type an answer"', () => {
    useAnswerDrafts.getState().setQuestion('tool-1', { chosen: [[]], customText: 'Use Postgres' });
    render(<PendingQuestionForm target={agentTarget} pending={question()} error={undefined} onError={vi.fn()} density="phone" />);

    expect(screen.getByLabelText('Your answer')).toHaveValue('Use Postgres');
    expect(screen.queryByRole('button', { name: 'Type an answer' })).toBeNull();
  });

  it('CodeRabbit: a keyboard-picked option (not yet clicked) is saved into the draft', () => {
    const { rerender } = render(<PendingQuestionForm target={agentTarget} pending={question()} error={undefined} onError={vi.fn()} density="desk" pick={null} />);
    rerender(<PendingQuestionForm target={agentTarget} pending={question()} error={undefined} onError={vi.fn()} density="desk" pick={{ optionIndex: 1, nonce: 1 }} />);

    expect(useAnswerDrafts.getState().questions['tool-1']?.chosen[0]).toEqual(['SQLite']);
  });

  describe('a question that takes several choices (PAN-8026)', () => {
    const several = (): PendingQuestion => {
      const pending = question();
      return { ...pending, questions: [{ ...pending.questions[0]!, multiSelect: true }] };
    };

    it('sends every chosen label in the order of the options, and a second click takes one out', async () => {
      const fetchMock = okFetch();
      render(<PendingQuestionForm target={agentTarget} pending={several()} error={undefined} onError={vi.fn()} density="desk" />);

      for (const name of [/MySQL/, /SQLite/, /Postgres/, /SQLite/]) fireEvent.click(screen.getByRole('button', { name }));
      expect(screen.getByRole('button', { name: /MySQL/ })).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByRole('button', { name: /SQLite/ })).toHaveAttribute('aria-pressed', 'false');
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));

      await waitFor(() => expect(fetchMock).toHaveBeenCalled());
      expect(lastCall(fetchMock).body).toEqual({ answers: ['Postgres, MySQL'], toolUseId: 'tool-1' });
    });

    it('adds each digit pick to the choices', () => {
      const props = { target: agentTarget, pending: several(), error: undefined, onError: vi.fn(), density: 'desk' as const };
      const { rerender } = render(<PendingQuestionForm {...props} pick={null} />);
      rerender(<PendingQuestionForm {...props} pick={{ optionIndex: 0, nonce: 1 }} />);
      rerender(<PendingQuestionForm {...props} pick={{ optionIndex: 2, nonce: 2 }} />);
      expect(useAnswerDrafts.getState().questions['tool-1']?.chosen).toEqual([['Postgres', 'MySQL']]);
    });

    it('keeps one choice on the phone', () => {
      render(<PendingQuestionForm target={agentTarget} pending={several()} error={undefined} onError={vi.fn()} density="phone" />);
      fireEvent.click(screen.getByRole('button', { name: /Postgres/ }));
      fireEvent.click(screen.getByRole('button', { name: /SQLite/ }));
      expect(screen.getAllByRole('button', { pressed: true }).map((button) => button.textContent)).toEqual(['SQLite']);
    });
  });

  it('Escape leaves the text box and is prevented, so that the panel around it stays (PAN-8026)', () => {
    render(<PendingQuestionForm target={agentTarget} pending={question()} error={undefined} onError={vi.fn()} density="desk" />);
    const input = screen.getByLabelText('Your answer');
    input.focus();
    expect(fireEvent.keyDown(input, { key: 'Escape' })).toBe(false);
    expect(document.activeElement).not.toBe(input);
  });
});
