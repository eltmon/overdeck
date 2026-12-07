import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserCookieImportSourceList } from '@overdeck/contracts';
import { SourceStep, type SourceStepProps } from '../SourceStep';

// PAN-6045 §5.14 / approved state import.source.

const list = (overrides: Partial<BrowserCookieImportSourceList> = {}): BrowserCookieImportSourceList => ({
  machine: 'workstation',
  platform: 'win32',
  policy: { allowed: true, message: null, organization: null, supportUrl: null },
  lastImport: null,
  importedProfileIds: [],
  sources: [
    { id: 'chrome', name: 'Chrome', engine: 'chromium', blocked: null, profiles: [{ directory: 'Default', name: 'Default', cookieCount: 1204 }] },
    { id: 'edge', name: 'Microsoft Edge', engine: 'chromium', blocked: 'appBoundEncryption', profiles: [{ directory: 'Default', name: 'Default', cookieCount: 88 }] },
  ],
  ...overrides,
});

const renderStep = (props: Partial<SourceStepProps> = {}) => {
  const handlers = { onCheck: vi.fn(), onWhy: vi.fn(), onFileError: vi.fn(), onCancel: vi.fn() };
  render(<SourceStep sources={list()} loadError={null} error={null} pending={false} {...handlers} {...props} />);
  return handlers;
};

afterEach(() => vi.restoreAllMocks());

describe('SourceStep', () => {
  it('renders a selectable profile with its count and a blocked one with its reason and Why?', () => {
    const handlers = renderStep();
    expect(screen.getByText('Chrome · Default')).toBeInTheDocument();
    expect(screen.getByText('1,204 cookies')).toBeInTheDocument();
    expect(screen.getByText(/can't be read: Chrome 127 and later lock cookies with an app-bound key/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Why?' }));
    expect(handlers.onWhy).toHaveBeenCalledWith(expect.objectContaining({ id: 'edge' }));
    fireEvent.click(screen.getByRole('radio', { name: /Chrome · Default/ }));
    expect(handlers.onCheck).toHaveBeenCalledWith({ kind: 'browser', sourceId: 'chrome', profileDirectory: 'Default' }, 'Chrome');
    expect(screen.getByText('Google sign-ins are never imported. Sign in to Google in this browser.')).toBeInTheDocument();
  });

  it('says when no browser with cookies was found', () => {
    renderStep({ sources: list({ sources: [] }) });
    expect(screen.getByText('No browsers with cookies were found on this machine (workstation).')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Import from a JSON file/ })).toBeInTheDocument();
  });

  it('shows only the policy message when cookie import is off', () => {
    renderStep({
      sources: list({ policy: { allowed: false, message: 'Acme IT turned off cookie import on this machine.', organization: 'Acme IT', supportUrl: null } }),
    });
    expect(screen.getByText('Acme IT turned off cookie import on this machine.')).toBeInTheDocument();
    expect(screen.queryByText('Chrome · Default')).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
  });

  it('refuses a file over 5 MB without a request, and checks a smaller one', async () => {
    const handlers = renderStep();
    const input = screen.getByTestId('cookie-import-file') as HTMLInputElement;
    const big = new File(['x'], 'big.json', { type: 'application/json' });
    Object.defineProperty(big, 'size', { value: 5 * 1024 * 1024 + 1 });
    fireEvent.change(input, { target: { files: [big] } });
    expect(handlers.onFileError).toHaveBeenCalledWith('The file is larger than 5 MB. Export fewer cookies and try again.');
    expect(handlers.onCheck).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { files: [new File(['[]'], 'c.json', { type: 'application/json' })] } });
    await vi.waitFor(() => expect(handlers.onCheck).toHaveBeenCalledWith({ kind: 'file', fileName: 'c.json', text: '[]' }, 'c.json'));
  });
});
