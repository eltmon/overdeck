import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useCookieImportWizard } from '../../../../lib/cookieImportWizardStore';
import { NewProfileDialog } from '../NewProfileDialog';

vi.mock('../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn().mockResolvedValue(undefined),
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json' }),
}));

// PAN-6044 WI-17: the New profile dialog (§5.15).

function renderDialog(onClose = vi.fn()) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <NewProfileDialog open onClose={onClose} />
    </QueryClientProvider>,
  );
  return onClose;
}

function mockFetch(create: (body: unknown) => Response) {
  const posts: unknown[] = [];
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input.toString();
    if (url === '/api/registered-projects') {
      return new Response(JSON.stringify([{ key: 'overdeck', name: 'Overdeck', path: '/p' }, { key: 'acme', path: '/a' }]), { status: 200 });
    }
    if (url === '/api/browser/profiles' && init?.method === 'POST') {
      const body = JSON.parse(init.body as string);
      posts.push(body);
      return create(body);
    }
    return new Response('{}', { status: 200 });
  }) as unknown as typeof fetch;
  return posts;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('NewProfileDialog (PAN-6044)', () => {
  it('posts the name and the project binding, then closes', async () => {
    const posts = mockFetch(() => new Response(JSON.stringify({ id: 'p-1', name: 'Staging' }), { status: 201 }));
    const onClose = renderDialog();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: ' Staging ' } });
    fireEvent.click(screen.getByLabelText('New tabs in a project'));
    const select = await screen.findByLabelText('Project');
    await screen.findByRole('option', { name: 'acme' });
    fireEvent.change(select, { target: { value: 'acme' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(posts).toEqual([{ name: 'Staging', bindTo: { kind: 'project', projectKey: 'acme' } }]));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('posts only the name with Choose later', async () => {
    const posts = mockFetch(() => new Response(JSON.stringify({ id: 'p-1', name: 'Work' }), { status: 201 }));
    renderDialog();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Work' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(posts).toEqual([{ name: 'Work' }]));
  });

  it('shows the route error under the Name field and stays open', async () => {
    mockFetch(() => new Response(JSON.stringify({ error: 'invalid_name', message: 'A profile named "Work" already exists.' }), { status: 400 }));
    const onClose = renderDialog();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Work' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('A profile named "Work" already exists.');
    expect(screen.getByLabelText('Name')).toHaveAttribute('aria-invalid', 'true');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('caps the name at 48 characters and needs one to create', () => {
    mockFetch(() => new Response('{}', { status: 201 }));
    renderDialog();
    expect(screen.getByLabelText('Name')).toHaveAttribute('maxLength', '48');
    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
  });

  // PAN-6045 WI-22: Start from.
  it('with Import cookies chosen, says Create and import… and opens the wizard for the new profile', async () => {
    useCookieImportWizard.getState().close();
    mockFetch(() => new Response(JSON.stringify({ id: 'p-0a1b2c3d', name: 'Work' }), { status: 201 }));
    const onClose = renderDialog();
    expect(screen.getByRole('button', { name: 'Create' })).toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Work' } });
    fireEvent.click(screen.getByRole('radio', { name: 'Import cookies from a browser' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create and import…' }));
    await waitFor(() => expect(useCookieImportWizard.getState()).toMatchObject({ isOpen: true, targetProfileId: 'p-0a1b2c3d' }));
    expect(onClose).toHaveBeenCalled();
    useCookieImportWizard.getState().close();
  });

  it('with Empty chosen, creates without opening the wizard', async () => {
    useCookieImportWizard.getState().close();
    mockFetch(() => new Response(JSON.stringify({ id: 'p-1', name: 'Plain' }), { status: 201 }));
    const onClose = renderDialog();
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Plain' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(useCookieImportWizard.getState().isOpen).toBe(false);
  });
});
