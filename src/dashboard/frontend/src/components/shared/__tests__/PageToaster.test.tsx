import { act, render, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Modal } from '../Modal';
import { PageToaster } from '../PageToaster';

function screenIs(narrow: boolean) {
  vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
    matches: narrow && query === '(max-width: 600px)',
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }));
}

function Page({ dialogs }: { dialogs: number }) {
  return (
    <>
      <PageToaster />
      {dialogs > 0 && <Modal title="Outer" onClose={() => {}}><button type="button">a</button></Modal>}
      {dialogs > 1 && <Modal title="Inner" onClose={() => {}}><button type="button">b</button></Modal>}
    </>
  );
}

const edge = () => document.querySelector('[data-sonner-toaster]')?.getAttribute('data-y-position');

async function shown(dialogs: number) {
  const view = render(<Page dialogs={dialogs} />);
  act(() => { toast('Saved', { duration: Infinity }); });
  await waitFor(() => expect(edge()).toBeDefined());
  return view;
}

describe('PageToaster (PAN-8531)', () => {
  afterEach(() => {
    act(() => { toast.dismiss(); });
    vi.restoreAllMocks();
  });

  it('puts a toast at the top of a narrow page only while a dialog is open', async () => {
    screenIs(true);
    const view = await shown(0);
    expect(edge()).toBe('bottom');
    view.rerender(<Page dialogs={1} />);
    await waitFor(() => expect(edge()).toBe('top'));
    view.rerender(<Page dialogs={0} />);
    await waitFor(() => expect(edge()).toBe('bottom'));
  });

  it('stays at the top when one of two nested dialogs closes', async () => {
    screenIs(true);
    const view = await shown(2);
    await waitFor(() => expect(edge()).toBe('top'));
    view.rerender(<Page dialogs={1} />);
    await waitFor(() => expect(edge()).toBe('top'));
  });

  it('leaves a toast at the bottom of a wide page with a dialog', async () => {
    screenIs(false);
    await shown(1);
    expect(edge()).toBe('bottom');
  });
});
