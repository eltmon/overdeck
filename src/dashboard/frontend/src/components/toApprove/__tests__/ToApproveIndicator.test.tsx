/** PAN-7881 WI-4: the top bar's button, its panel and the one-time notice. */
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { toast, Toaster } from 'sonner';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TO_APPROVE_NOTICE, useToApproveDrafts } from '../../../lib/toApprove';
import { TO_APPROVE_QUERY_KEY } from '../../../lib/watchedFeedKeys';
import { ToApproveIndicator } from '../ToApproveIndicator';
import { entry, feedOf, machine, renderWithClient } from './fixtures';

const button = () => screen.findByTestId('to-approve-indicator');

afterEach(() => {
  toast.dismiss();
  cleanup();
  useToApproveDrafts.setState({ drafts: {} });
  vi.unstubAllGlobals();
});

describe('ToApproveIndicator', () => {
  it('counts what waits and opens the list', async () => {
    machine(feedOf(entry(), entry({ id: 'm-2' })));
    renderWithClient(<ToApproveIndicator />);
    expect(await button()).toHaveTextContent('To approve · 2');
    fireEvent.click(await button());
    expect(screen.getByRole('dialog', { name: 'To approve' })).toHaveFocus();
    expect(screen.getAllByTestId('to-approve-card')).toHaveLength(2);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(await button()).toHaveFocus();
  });

  it('is not in the page when nothing waits and nobody else can write', async () => {
    machine({ ...feedOf(), othersCanWrite: false });
    const { client, container } = renderWithClient(<ToApproveIndicator />);
    await waitFor(() => expect(client.getQueryData(TO_APPROVE_QUERY_KEY)).toBeDefined());
    expect(container).toBeEmptyDOMElement();
  });

  it.each([403, 404])('is not in the page of a viewer or a machine that answers %i', async (status) => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'no' }, { status })));
    const { client, container } = renderWithClient(<ToApproveIndicator />);
    await waitFor(() => expect(client.getQueryData(TO_APPROVE_QUERY_KEY)).toBeDefined());
    expect(container).toBeEmptyDOMElement();
  });

  it('keeps an edit while the panel is closed', async () => {
    machine(feedOf(entry()));
    renderWithClient(<ToApproveIndicator />);
    fireEvent.click(await button());
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'half an edit' } });
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(await button());
    expect(screen.getByRole('textbox')).toHaveValue('half an edit');
  });

  it('tells once that messages wait now, and "Got it" on another device takes it away', async () => {
    const { state, sent } = machine({ ...feedOf(), noticeSeen: false });
    const { client } = renderWithClient(<><ToApproveIndicator /><Toaster /></>);
    expect(TO_APPROVE_NOTICE).toContain('in Slack, Google Chat, Linear, GitHub, Jira and Rally wait for you');
    expect(await screen.findByText(TO_APPROVE_NOTICE)).toBeInTheDocument();
    fireEvent.click(await button());
    expect(screen.getByTestId('to-approve-notice')).toHaveTextContent(TO_APPROVE_NOTICE);
    // Another device read it.
    state.feed = feedOf();
    await act(async () => { await client.invalidateQueries({ queryKey: TO_APPROVE_QUERY_KEY }); });
    await waitFor(() => expect(screen.queryByText(TO_APPROVE_NOTICE)).toBeNull());
    expect(sent).toEqual([]);
  });

  it('stores "Got it" on the machine', async () => {
    const { sent } = machine({ ...feedOf(entry()), noticeSeen: false });
    renderWithClient(<ToApproveIndicator />);
    fireEvent.click(await button());
    fireEvent.click(screen.getByRole('button', { name: 'Got it' }));
    await waitFor(() => expect(screen.queryByTestId('to-approve-notice')).toBeNull());
    expect(sent.map(({ path }) => path)).toEqual(['/api/to-approve/notice-seen']);
  });
});
