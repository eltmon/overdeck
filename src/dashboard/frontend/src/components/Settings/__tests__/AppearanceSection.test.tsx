import React from 'react';
import { DESIGN_LANGUAGE_IDS, DESIGN_LANGUAGES } from '@overdeck/contracts';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toast } from 'sonner';
import { installStrictFetchMock } from '../../../test-utils/strictFetchMock';
import { AppearanceSection } from '../sections/AppearanceSection';
import { useDesignLanguage } from '../../../hooks/useDesignLanguage';
import { useTheme } from '../../../hooks/useTheme';
import { useUIPreferences, type UIPreferences } from '../../../hooks/useUIPreferences';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test' })) }));

const DEFAULT_UI_PREFERENCES: UIPreferences = { readyToMergeShimmer: true, tokenRate: true, singleKeyShortcuts: true };

function renderSection(uiPrefs: UIPreferences, updateUIPrefs = vi.fn()) {
  return render(<AppearanceSection uiPrefs={uiPrefs} updateUIPrefs={updateUIPrefs} />);
}

describe('AppearanceSection', () => {
  let mockLocalStorage: Record<string, string>;
  let fetchControl: ReturnType<typeof installStrictFetchMock>;
  let themeBefore: ReturnType<typeof useTheme.getState>['theme'];
  let darkBefore: boolean;

  beforeEach(() => {
    themeBefore = useTheme.getState().theme;
    darkBefore = document.documentElement.classList.contains('dark');
    mockLocalStorage = {};
    vi.stubGlobal('localStorage', {
      getItem: vi.fn((key: string) => mockLocalStorage[key] || null),
      setItem: vi.fn((key: string, value: string) => {
        mockLocalStorage[key] = value;
      }),
      removeItem: vi.fn((key: string) => {
        delete mockLocalStorage[key];
      }),
      clear: vi.fn(() => {
        mockLocalStorage = {};
      }),
      length: 0,
      key: vi.fn(() => null),
    });
    document.documentElement.dataset.theme = 'broadsheet';
    useDesignLanguage.setState({ designLanguage: 'broadsheet' });
    fetchControl = installStrictFetchMock(({ method, url }) => {
      if (method === 'PUT' && (url === '/api/settings/design-language' || url === '/api/settings/ui-theme')) {
        return Response.json({ success: true });
      }
      return undefined;
    });
  });

  afterEach(async () => {
    await fetchControl.assertNoUnexpectedRequests();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    delete document.documentElement.dataset.theme;
    useTheme.setState({ theme: themeBefore, resolvedTheme: themeBefore });
    document.documentElement.classList.toggle('dark', darkBefore);
  });

  it('starts with light or dark, then the theme, then the text size (PAN-7928)', () => {
    renderSection(DEFAULT_UI_PREFERENCES);
    const inOrder = [
      screen.getByText('Light or dark'),
      screen.getByText('Overdeck Theme'),
      screen.getByTestId('text-size-help'),
      screen.getByRole('table', { name: 'What the colors mean' }),
      screen.getByText('Color theme'),
      screen.getByRole('switch', { name: 'Toggle Ready to Merge shimmer' }),
    ];
    for (const [index, element] of inOrder.slice(1).entries()) {
      expect(inOrder[index]!.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it('applies Light or Dark at once and marks the choice with a check icon (PAN-7928)', async () => {
    useTheme.setState({ theme: 'dark', resolvedTheme: 'dark' });
    document.documentElement.classList.add('dark');
    const user = userEvent.setup();
    renderSection(DEFAULT_UI_PREFERENCES);
    const group = screen.getByRole('group', { name: 'Light or dark' });
    const light = within(group).getByRole('button', { name: 'Light' });
    const dark = within(group).getByRole('button', { name: 'Dark' });
    expect(dark).toHaveAttribute('aria-pressed', 'true');

    await user.click(light);

    expect(useTheme.getState().theme).toBe('light');
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(light).toHaveAttribute('aria-pressed', 'true');
    expect(dark).toHaveAttribute('aria-pressed', 'false');
    expect(light.querySelector('.lucide-check')).not.toBeNull();
    expect(dark.querySelector('.lucide-check')).toBeNull();
  });

  it.each([
    ['MacIntel', '⌘'],
    ['Linux x86_64', 'Ctrl'],
  ])('tells the zoom keys on %s and has no size control (PAN-7928)', (platform, key) => {
    const spy = vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform);
    renderSection(DEFAULT_UI_PREFERENCES);
    const help = screen.getByTestId('text-size-help');
    expect(help).toHaveTextContent('Overdeck has no text size setting.');
    expect(help).toHaveTextContent(`press ${key} and +`);
    expect(help).toHaveTextContent(`${key} and - makes it smaller, ${key} and 0 resets it.`);
    expect(help.querySelector('button, input, select')).toBeNull();
    spy.mockRestore();
  });

  it('renders a card with name, description and a self-themed specimen for every registered theme', () => {
    renderSection(DEFAULT_UI_PREFERENCES);

    expect(screen.getAllByTestId(/^theme-card-/)).toHaveLength(DESIGN_LANGUAGE_IDS.length);
    for (const id of DESIGN_LANGUAGE_IDS) {
      const card = screen.getByTestId(`theme-card-${id}`);
      expect(within(card).getByText(DESIGN_LANGUAGES[id].name)).toBeInTheDocument();
      expect(within(card).getByText(DESIGN_LANGUAGES[id].description)).toBeInTheDocument();
      const specimen = within(card).getByTestId(`theme-specimen-${id}`);
      expect(specimen).toHaveAttribute('data-theme', id);
      expect(within(specimen).getByTestId(`theme-specimen-header-${id}`)).toHaveClass('bg-chrome', 'border-chrome-border');
      expect(specimen).toHaveAttribute('aria-hidden', 'true');
      expect(within(specimen).getByText('New')).toHaveClass('bg-primary', 'text-primary-foreground');
      expect(within(specimen).getByText('Selected')).toHaveClass('selected-row');
    }
  });

  describe.each(['light', 'dark'] as const)('in %s mode', (mode) => {
    beforeEach(() => {
      const wasDark = document.documentElement.classList.contains('dark');
      document.documentElement.classList.toggle('dark', mode === 'dark');
      return () => { document.documentElement.classList.toggle('dark', wasDark); };
    });

    it('previews every theme without saving settings or sending a real answer', async () => {
      const user = userEvent.setup();
      renderSection(DEFAULT_UI_PREFERENCES);
      const trigger = screen.getByRole('button', { name: 'Preview dialog' });
      await user.click(trigger);
      const dialog = screen.getByRole('dialog', { name: 'Dialog preview' });
      const picker = within(dialog).getByRole('combobox', { name: 'Preview theme' });
      expect(picker).toHaveValue('broadsheet');
      for (const id of DESIGN_LANGUAGE_IDS) {
        await user.selectOptions(picker, id);
        expect(dialog.closest('[data-theme]')).toHaveAttribute('data-theme', id);
        expect(document.documentElement.dataset.theme).toBe('broadsheet');
        expect(document.documentElement.classList.contains('dark')).toBe(mode === 'dark');
      }
      const choice = within(dialog).getByRole('button', { name: /As changes land/ });
      await user.click(choice);
      expect(choice).toHaveAttribute('aria-pressed', 'true');
      await user.type(within(dialog).getByRole('textbox'), 'Weekly');
      expect(choice).toHaveAttribute('aria-pressed', 'false');
      await user.keyboard('{Escape}');
      expect(dialog).not.toBeInTheDocument();
      expect(trigger).toHaveFocus();
      await user.click(trigger);
      expect(screen.getByRole('combobox', { name: 'Preview theme' })).toHaveValue('broadsheet');
      await user.click(screen.getByRole('button', { name: 'Finish preview' }));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(fetchControl.fetchMock).not.toHaveBeenCalled();
      expect(localStorage.setItem).not.toHaveBeenCalled();
    });

    it.each(DESIGN_LANGUAGE_IDS)('saves and applies the %s preview without changing mode', async (id) => {
      const user = userEvent.setup();
      renderSection(DEFAULT_UI_PREFERENCES);
      const card = screen.getByTestId(`theme-card-${id}`);
      await user.click(within(card).getByTestId(`theme-specimen-${id}`));

      await waitFor(() => expect(localStorage.getItem('overdeck.ui.designLanguage')).toBe(id));
      expect(document.documentElement.dataset.theme).toBe(id);
      expect(document.documentElement.classList.contains('dark')).toBe(mode === 'dark');
      const puts = fetchControl.fetchMock.mock.calls.filter(([, init]) => (init as RequestInit)?.method === 'PUT');
      expect(puts.map(([url, init]) => [url, JSON.parse(String((init as RequestInit).body))])).toEqual([['/api/settings/design-language', { theme: id }]]);
      expect(card).toHaveAttribute('aria-pressed', 'true');
    });
  });

  it('shows an error and keeps the previous theme when the save fails', async () => {
    fetchControl = installStrictFetchMock(({ method, url }) =>
      (method === 'PUT' && url === '/api/settings/design-language' ? Response.json({ error: 'disk full' }, { status: 500 }) : undefined));
    const user = userEvent.setup();
    renderSection(DEFAULT_UI_PREFERENCES);
    await user.click(screen.getByTestId('theme-card-blueprint'));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('Failed to save Overdeck Theme')));
    expect(document.documentElement.dataset.theme).toBe('broadsheet');
    expect(screen.getByTestId('theme-card-broadsheet')).toHaveAttribute('aria-pressed', 'true');
  });

  it('flips documentElement.dataset.theme immediately and persists the mirror when Broadsheet is clicked', async () => {
    useDesignLanguage.setState({ designLanguage: 'ledger' });
    document.documentElement.dataset.theme = 'ledger';
    const user = userEvent.setup();
    renderSection(DEFAULT_UI_PREFERENCES);

    await user.click(screen.getByTestId('theme-card-broadsheet'));

    await waitFor(() => {
      expect(document.documentElement.dataset.theme).toBe('broadsheet');
    });
    expect(localStorage.setItem).toHaveBeenCalledWith('overdeck.ui.designLanguage', 'broadsheet');

    const putCall = fetchControl.fetchMock.mock.calls.find(([, init]) => (init as RequestInit)?.method === 'PUT');
    expect(putCall).toBeDefined();
    const body = JSON.parse(String((putCall?.[1] as RequestInit).body));
    expect(body).toEqual({ theme: 'broadsheet' });

    // Simulated reload: a fresh read of the persisted mirror reflects the new choice.
    expect(localStorage.getItem('overdeck.ui.designLanguage')).toBe('broadsheet');
  });

  it('shows the selected treatment on the active card and the unselected treatment on the other', () => {
    useDesignLanguage.setState({ designLanguage: 'broadsheet' });
    renderSection(DEFAULT_UI_PREFERENCES);

    expect(screen.getByTestId('theme-card-broadsheet').className).toContain('border-primary');
    expect(screen.getByTestId('theme-card-broadsheet').className).toContain('bg-muted');
    expect(screen.getByTestId('theme-card-ledger').className).not.toContain('border-primary');
  });

  it('renders and toggles the Ready to Merge shimmer switch unchanged', async () => {
    const updateUIPrefs = vi.fn();
    const user = userEvent.setup();
    renderSection({ ...DEFAULT_UI_PREFERENCES, readyToMergeShimmer: true }, updateUIPrefs);

    const toggle = screen.getByRole('switch', { name: 'Toggle Ready to Merge shimmer' });
    expect(toggle).toHaveAttribute('aria-checked', 'true');

    await user.click(toggle);

    expect(updateUIPrefs).toHaveBeenCalledWith({ readyToMergeShimmer: false });
  });

  it('shows the token use switch on by default and turns it off (PAN-7208)', async () => {
    const updateUIPrefs = vi.fn();
    const user = userEvent.setup();
    const { result } = renderHook(() => useUIPreferences());
    renderSection(result.current.prefs, updateUIPrefs);

    const toggle = screen.getByRole('switch', { name: 'Toggle token use in the top bar' });
    expect(toggle).toHaveAttribute('aria-checked', 'true');

    await user.click(toggle);

    expect(updateUIPrefs).toHaveBeenCalledWith({ tokenRate: false });
  });

  it('ends with the switch for single-key shortcuts, on by default, and turns it off (PAN-8431)', async () => {
    const updateUIPrefs = vi.fn();
    const user = userEvent.setup();
    const { result } = renderHook(() => useUIPreferences());
    renderSection(result.current.prefs, updateUIPrefs);

    const toggle = screen.getByRole('switch', { name: 'Toggle single-key shortcuts' });
    expect(screen.getAllByRole('switch').at(-1)).toBe(toggle);
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText(/Turn this off if you use voice control\./)).toBeInTheDocument();

    await user.click(toggle);

    expect(updateUIPrefs).toHaveBeenCalledWith({ singleKeyShortcuts: false });
  });
});
