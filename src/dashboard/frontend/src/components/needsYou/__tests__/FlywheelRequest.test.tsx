import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MessageSendError, sendConversationMessage } from '../../../lib/composerSend';
import { resetFlywheelAnswers, type AnswerableRow } from '../../../lib/needsYou/flywheelAnswers';
import { FlywheelRequest, FlywheelRequestAnswer } from '../FlywheelRequest';

vi.mock('../../../lib/composerSend', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/composerSend')>()),
  sendConversationMessage: vi.fn(),
}));

const send = vi.mocked(sendConversationMessage);
const ROW: AnswerableRow = { key: 'which name?', text: 'Which name?', firstRaisedAt: '2026-12-27T18:35:00.000Z' };
const input = () => screen.getByRole('textbox', { name: 'Your answer to the Flywheel' });

beforeEach(() => {
  resetFlywheelAnswers();
  send.mockReset().mockResolvedValue(null);
});

describe('FlywheelRequestAnswer (PAN-7710)', () => {
  it('sends the item and the answer', async () => {
    const onCardClick = vi.fn();
    const onPageKey = vi.fn();
    render(<div onClick={onCardClick} onKeyDown={onPageKey}><FlywheelRequestAnswer row={ROW} /></div>);
    const button = screen.getByRole('button', { name: 'Send' });
    expect(button).toBeDisabled();
    fireEvent.click(input());
    fireEvent.change(input(), { target: { value: '  Overdeck  ' } });
    // The Enter that ends an IME composition chooses a word.
    fireEvent.keyDown(input(), { key: 'Enter', isComposing: true });
    fireEvent.keyDown(input(), { key: 'n' });
    expect(send).not.toHaveBeenCalled();
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(await screen.findByRole('status')).toHaveTextContent('Sent, the Flywheel answers in its next look');
    expect(screen.getByText('Your answer: Overdeck')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(send.mock.calls[0]?.[1]).toBe('Operator answered your needs-you item:\n\nItem: Which name?\nAnswer: Overdeck');
    expect(onCardClick).not.toHaveBeenCalled();
    expect(onPageKey).not.toHaveBeenCalled();
  });

  it('keeps the typed text after a refused send', async () => {
    send.mockRejectedValue(new MessageSendError('x', { status: 422, reason: 'Session has ended' }));
    const { unmount } = render(<FlywheelRequestAnswer row={ROW} />);
    fireEvent.change(input(), { target: { value: 'Overdeck' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Not sent: Session has ended');
    expect(input()).toHaveValue('Overdeck');
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
    unmount();
    render(<FlywheelRequestAnswer row={ROW} />);
    expect(input()).toHaveValue('Overdeck');
  });

  it('shows the sent line from row.answer without a send in this tab', () => {
    render(<FlywheelRequestAnswer row={{ ...ROW, answer: { text: 'From the phone', at: '2026-12-27T19:00:00.000Z' } }} />);
    expect(screen.getByRole('status')).toHaveTextContent('Sent, the Flywheel answers in its next look');
    expect(screen.getByText('Your answer: From the phone')).toBeInTheDocument();
    expect(send).not.toHaveBeenCalled();
  });

  it('is marked as answered from the send on, and no longer after a failure (PAN-8037)', async () => {
    let refuse = (_error: Error): void => {};
    send.mockImplementationOnce(() => new Promise((_resolve, reject) => { refuse = reject; }));
    render(<FlywheelRequest row={{ ...ROW, label: 'Which name?', context: null, firstRaisedTick: 4 } as never} />);
    const block = screen.getByTestId('flywheel-request');
    expect(block).toHaveAttribute('data-key-block');
    expect(block).not.toHaveAttribute('data-answered');
    fireEvent.change(input(), { target: { value: 'Overdeck' } });
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(block).toHaveAttribute('data-answered');
    refuse(new MessageSendError('x', { status: 422, reason: 'Session has ended' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Not sent: Session has ended');
    expect(block).not.toHaveAttribute('data-answered');
    expect(input()).toHaveValue('Overdeck');
    fireEvent.keyDown(input(), { key: 'Enter' });
    await screen.findByRole('status');
    expect(block).toHaveAttribute('data-answered');
  });
});
