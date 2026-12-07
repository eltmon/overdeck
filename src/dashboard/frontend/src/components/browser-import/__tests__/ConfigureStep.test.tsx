import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { BrowserCookieImportCheck, BrowserProfileView } from '@overdeck/contracts';
import { ConfigureStep } from '../ConfigureStep';

// PAN-6045 §5.14 / approved state import.configure.

const profile = (id: string, name: string): BrowserProfileView =>
  ({ id, name, kind: 'persistent', builtIn: false, source: null, owner: null, bindings: [], cookies: null, openTabs: 0, createdAt: null }) as unknown as BrowserProfileView;

const profiles = [profile('default', 'Default'), profile('incognito', 'Incognito'), profile('agents', 'Agents'), profile('p-1', 'ACME staging')];

const check = (domains: number): BrowserCookieImportCheck => ({
  checkId: 'c-1',
  sourceLabel: 'Chrome · Default',
  sourceName: 'Chrome',
  total: 1204,
  importable: 1187,
  skippedGoogle: 12,
  skippedInvalid: 5,
  domains: Array.from({ length: Math.min(12, domains) }, (_, index) => `site${index}.test`),
  moreDomains: Math.max(0, domains - 12),
});

const renderConfigure = (targetProfileId: string | null, domains = 3) => {
  const handlers = { onImport: vi.fn(), onBack: vi.fn(), onCancel: vi.fn() };
  render(
    <ConfigureStep check={check(domains)} machine="workstation" profiles={profiles} targetProfileId={targetProfileId} pending={false} error={null} {...handlers} />,
  );
  return handlers;
};

describe('ConfigureStep', () => {
  it('offers every profile except Incognito and selects the target profile', () => {
    const handlers = renderConfigure('p-1');
    const select = screen.getByRole('combobox', { name: 'Existing profile' }) as HTMLSelectElement;
    expect([...select.options].map((option) => option.textContent)).toEqual(['Default', 'Agents', 'ACME staging']);
    expect(select.value).toBe('p-1');
    fireEvent.click(screen.getByRole('button', { name: 'Import' }));
    expect(handlers.onImport).toHaveBeenCalledWith({ kind: 'existing', profileId: 'p-1' });
  });

  it('shows 12 domain chips and the rest as +N more, and names a new profile after the source', () => {
    const handlers = renderConfigure(null, 52);
    expect(screen.getByText('site11.test')).toBeInTheDocument();
    expect(screen.getByText('+40 more')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'New profile name' })).toHaveValue('Chrome · Default');
    expect(screen.getByText(/1,204 cookies/)).toBeInTheDocument();
    expect(screen.getByText(/Chrome is on this machine/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Import' }));
    expect(handlers.onImport).toHaveBeenCalledWith({ kind: 'new', name: 'Chrome · Default' });
  });
});
