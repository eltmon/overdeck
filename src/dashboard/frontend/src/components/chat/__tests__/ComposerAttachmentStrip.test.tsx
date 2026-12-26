import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PendingAttachment } from '../../../lib/composerStore';
import { ComposerAttachmentStrip } from '../ComposerAttachmentStrip';

afterEach(cleanup);

function renderCard(state: Partial<PendingAttachment>) {
  const attachment: PendingAttachment = {
    id: 'att-1',
    conversationName: 'conv',
    kind: 'image',
    file: new File(['x'], 'shot.png', { type: 'image/png' }),
    previewUrl: null,
    serverPath: null,
    error: null,
    ...state,
  };
  const onRetry = vi.fn();
  render(<ComposerAttachmentStrip attachments={[attachment]} onOpenImage={vi.fn()} onRemove={vi.fn()} onRetry={onRetry} />);
  return { onRetry };
}

const live = (phase: NonNullable<PendingAttachment['upload']>['phase'], percent: number | null) => ({ upload: { phase, percent } });

describe('ComposerAttachmentStrip', () => {
  it.each<[string, Partial<PendingAttachment>]>([
    ['Uploading…', {}],
    ['Waiting to upload', live('queued', null)],
    ['Uploading…', live('uploading', null)],
    ['Uploading 0%', live('uploading', 0)],
    ['Uploading 42%', live('uploading', 42)],
    ['Saving…', live('uploading', 100)],
    ['Connection lost, retrying…', live('reconnecting', null)],
    ['Retrying…', live('retrying', null)],
    ['Retrying 42%', live('retrying', 42)],
    ['Saving…', live('retrying', 100)],
    ['Uploaded', { serverPath: '/tmp/shot.png', upload: null }],
    ['Upload failed', { error: 'No progress for 15 seconds', retryable: true, upload: null }],
    ['Upload failed: Larger than the 5 MB limit', { error: 'Larger than the 5 MB limit', retryable: false, upload: null }],
  ])('shows "%s"', (label, state) => {
    renderCard(state);
    expect(screen.getByText(label)).toBeInTheDocument();
  });

  it('draws a progress bar only while bytes are moving', () => {
    renderCard(live('uploading', 42));
    expect(screen.getByRole('progressbar', { name: 'Uploading shot.png' })).toHaveAttribute('aria-valuenow', '42');
    cleanup();
    for (const state of [live('uploading', null), live('uploading', 100), { serverPath: '/tmp/x', upload: null }]) {
      renderCard(state);
      expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
      cleanup();
    }
  });

  it('offers Retry on a failed card and passes its id', () => {
    const { onRetry } = renderCard({ error: 'No progress for 15 seconds', retryable: true });
    expect(screen.getByTitle('No progress for 15 seconds')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry upload of shot.png' }));
    expect(onRetry).toHaveBeenCalledWith('att-1');
  });

  it('offers no Retry when the file itself was refused', () => {
    renderCard({ error: 'File content does not match declared MIME type', retryable: false });
    expect(screen.queryByRole('button', { name: /Retry/ })).not.toBeInTheDocument();
  });

  it('shows the size of a file that has not failed', () => {
    renderCard({ kind: 'file', ...live('uploading', 42) });
    expect(screen.getByText('· 1 B')).toBeInTheDocument();
    cleanup();
    renderCard({ kind: 'file', error: 'The server answered 500' });
    expect(screen.queryByText('· 1 B')).not.toBeInTheDocument();
  });
});
