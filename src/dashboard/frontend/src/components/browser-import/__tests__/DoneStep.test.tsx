import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { BrowserCookieImportRunStatus } from '@overdeck/contracts';
import { DoneStep } from '../DoneStep';

// PAN-6045 §5.14 / approved state import.done.

const done = (skippedDomains: string[]): BrowserCookieImportRunStatus => ({
  checkId: 'c-1',
  state: 'done',
  total: 1204,
  written: 1204,
  currentDomain: null,
  result: { profileId: 'p-1', profileName: 'ACME staging', imported: 1187, skipped: 17, skippedGoogle: 12, skippedInvalid: 5, skippedDomains },
  failure: null,
});

describe('DoneStep', () => {
  it('summarizes the import, shows at most 20 skipped sites and opens a tab in the profile', () => {
    const onOpenTab = vi.fn();
    render(
      <DoneStep status={done(Array.from({ length: 25 }, (_, index) => `skip${index}.test`))} opening={false} onOpenTab={onOpenTab} onDone={vi.fn()} />,
    );
    expect(screen.getByText('Imported 1,187 cookies into ACME staging. Skipped 17: 12 Google, 5 invalid.')).toBeInTheDocument();
    expect(screen.getByTestId('skipped-domains').children).toHaveLength(20);
    fireEvent.click(screen.getByRole('button', { name: 'Open a tab with this profile' }));
    expect(onOpenTab).toHaveBeenCalledWith('p-1');
  });
});
