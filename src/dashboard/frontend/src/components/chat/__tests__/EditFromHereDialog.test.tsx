/** PAN-5852 WI-9: the Edit from here dialog's reasons, POST body, and D-18 composer handling. */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RewindOptions } from '../../../lib/conversationRewind';

const lib = vi.hoisted(() => ({
  fetchRewindOptions: vi.fn(),
  fetchAttachmentFiles: vi.fn(),
  postRewind: vi.fn(),
  applyRewindToComposer: vi.fn(),
}));
vi.mock('../../../lib/conversationRewind', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/conversationRewind')>()),
  fetchRewindOptions: lib.fetchRewindOptions,
  fetchAttachmentFiles: lib.fetchAttachmentFiles,
  postRewind: lib.postRewind,
  applyRewindToComposer: lib.applyRewindToComposer,
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { RewindRequestError } from '../../../lib/conversationRewind';
import { EDIT_FROM_HERE_HEAD_MOVED, EditFromHereDialog } from '../EditFromHereDialog';

const CONV = 'conv-edit';
const files = [new File(['x'], 'notes.txt', { type: 'text/plain' })];

function options(overrides: Partial<RewindOptions> = {}): RewindOptions {
  return {
    conversation: { ok: true },
    files: { available: true, headMoved: false },
    restore: { prompt: 'Fix the bug', attachments: [{ fileName: 'notes.txt', url: '/api/conversations/conv-edit/attachments/notes.txt' }] },
    lastRowId: 'r42',
    ...overrides,
  };
}

async function open(opts: RewindOptions, onClose = vi.fn()) {
  lib.fetchRewindOptions.mockResolvedValue(opts);
  lib.fetchAttachmentFiles.mockResolvedValue(files);
  await act(async () => { render(<EditFromHereDialog conversationName={CONV} messageId="u7" onClose={onClose} />); });
  return onClose;
}

beforeEach(() => {
  for (const fn of Object.values(lib)) fn.mockReset();
});

afterEach(() => { vi.restoreAllMocks(); });

describe('EditFromHereDialog (PAN-5852 WI-9)', () => {
  it('disables Revert files too and shows the server reason under it', async () => {
    await open(options({ files: { available: false, reason: 'No snapshot was taken before this message.' } }));
    expect(screen.getByTestId('edit-from-here-revert-files')).toBeDisabled();
    expect(screen.getByTestId('edit-from-here-files-reason')).toHaveTextContent('No snapshot was taken before this message.');
    expect(screen.getByTestId('edit-from-here-keep')).toBeEnabled();
  });

  it('shows the commits-stay-in-history line when HEAD moved', async () => {
    await open(options({ files: { available: true, headMoved: true } }));
    expect(screen.getByText(EDIT_FROM_HERE_HEAD_MOVED)).toBeInTheDocument();
  });

  it('shows the reason and disables both actions for an ineligible conversation', async () => {
    await open(options({ conversation: { ok: false, code: 'ineligible', reason: 'This conversation has ended.' } }));
    expect(screen.getByTestId('edit-from-here-ineligible')).toHaveTextContent('This conversation has ended.');
    expect(screen.getByTestId('edit-from-here-keep')).toBeDisabled();
    expect(screen.getByTestId('edit-from-here-revert-files')).toBeDisabled();
  });

  it.each([
    ['Revert and keep changes', 'edit-from-here-keep', false],
    ['Revert files too', 'edit-from-here-revert-files', true],
  ] as const)('%s posts expectedLastRowId from the options unchanged', async (_label, testId, restoreFiles) => {
    lib.postRewind.mockResolvedValue({ filesRestored: restoreFiles });
    await open(options());
    await act(async () => { fireEvent.click(screen.getByTestId(testId)); });
    expect(lib.postRewind).toHaveBeenCalledWith(CONV, { messageId: 'u7', expectedLastRowId: 'r42', restoreFiles });
  });

  it('Enter posts restoreFiles false, applies the prompt and closes on 200', async () => {
    lib.postRewind.mockResolvedValue({ filesRestored: false });
    const onClose = await open(options());
    const form = screen.getByTestId('edit-from-here-keep').closest('form')!;
    await act(async () => { fireEvent.submit(form); });
    expect(lib.postRewind).toHaveBeenCalledWith(CONV, { messageId: 'u7', expectedLastRowId: 'r42', restoreFiles: false });
    expect(lib.applyRewindToComposer).toHaveBeenCalledWith(CONV, 'Fix the bug', files);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('a 409 keeps the dialog open with the error and leaves the composer unchanged', async () => {
    lib.postRewind.mockRejectedValue(new RewindRequestError('The conversation has changed. Select a message to rewind again.', 409, 'stale'));
    const onClose = await open(options());
    await act(async () => { fireEvent.click(screen.getByTestId('edit-from-here-keep')); });
    expect(screen.getByTestId('edit-from-here-error')).toHaveTextContent('The conversation has changed.');
    expect(lib.applyRewindToComposer).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('a 500 still applies the prompt to the composer and shows the error', async () => {
    lib.postRewind.mockRejectedValue(new RewindRequestError('Files were restored, but the conversation could not be rewound: boom', 500, 'transcript-failed'));
    const onClose = await open(options());
    await act(async () => { fireEvent.click(screen.getByTestId('edit-from-here-keep')); });
    expect(lib.applyRewindToComposer).toHaveBeenCalledWith(CONV, 'Fix the bug', files);
    expect(screen.getByTestId('edit-from-here-error')).toHaveTextContent('could not be rewound');
    expect(onClose).not.toHaveBeenCalled();
    // The prompt is already back: retrying would add it twice.
    expect(screen.getByTestId('edit-from-here-keep')).toBeDisabled();
  });

  it('reads Rewinding conversation… and disables every button while posting', async () => {
    let finish: (value: unknown) => void = () => {};
    lib.postRewind.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    await open(options());
    await act(async () => { fireEvent.click(screen.getByTestId('edit-from-here-keep')); });
    expect(screen.getByTestId('edit-from-here-keep')).toHaveTextContent('Rewinding conversation…');
    expect(screen.getByTestId('edit-from-here-keep')).toBeDisabled();
    expect(screen.getByTestId('edit-from-here-revert-files')).toBeDisabled();
    expect(screen.getByText('Cancel')).toBeDisabled();
    await act(async () => { finish({ filesRestored: false }); });
  });
});
