import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { spendAnswer } from '../../__tests__/spendFixture';
import { ShareCard } from '../ShareCard';

// PAN-6056 D-4: the share card; nothing is posted without a click.

let open: ReturnType<typeof vi.fn>;

beforeEach(() => {
  open = vi.fn();
  vi.stubGlobal('open', open);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const data = () => {
  const answer = spendAnswer();
  answer.totals.cost = 12.34;
  return answer;
};

describe('ShareCard', () => {
  it('opens an X post draft with the total only when Share on X is clicked', () => {
    render(<ShareCard data={data()} />);
    expect(open).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Share on X' }));
    expect(open).toHaveBeenCalledTimes(1);
    const url = open.mock.calls[0]![0] as string;
    expect(url.startsWith('https://x.com/intent/post?text=')).toBe(true);
    const text = decodeURIComponent(url.slice('https://x.com/intent/post?text='.length));
    expect(text).toContain('12.34');
    expect(text).toContain('past 30 days');
  });

  it('downloads the PNG when ClipboardItem is missing', async () => {
    vi.stubGlobal('ClipboardItem', undefined);
    const blob = new Blob(['png'], { type: 'image/png' });
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (callback: BlobCallback) { callback(blob); });
    const createUrl = vi.fn(() => 'blob:usage');
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: createUrl, revokeObjectURL: vi.fn() }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    render(<ShareCard data={data()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy image' }));
    await waitFor(() => expect(click).toHaveBeenCalled());
    expect(createUrl).toHaveBeenCalledWith(blob);
    expect(screen.getByRole('status').textContent).toBe('Downloaded overdeck-usage.png');
  });
});
