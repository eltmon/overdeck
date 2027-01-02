import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RolesPanel } from '../RolesPanel';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const settingsPayload = {
  workhorses: {
    expensive: 'claude-opus-4-7',
    mid: 'claude-sonnet-4-6',
    cheap: 'claude-haiku-4-5',
  },
  roles: {
    plan: { model: 'workhorse:expensive' },
    work: { model: 'workhorse:mid' },
    review: {
      model: 'workhorse:expensive',
      sub: {
        security: { model: 'workhorse:expensive' },
        correctness: { model: 'workhorse:mid' },
        performance: { model: 'workhorse:mid' },
        requirements: { model: 'workhorse:mid' },
      },
    },
    test: { model: 'workhorse:mid' },
    ship: { model: 'workhorse:mid' },
    flywheel: {
      model: 'claude-opus-4-7',
      effort: 'high',
      maxAgents: 8,
      scope: 'pan-only',
    },
  },
  models: {
    providers: {
      anthropic: false,
      kimi: true,
    },
  },
};

function renderPanel() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <RolesPanel />
    </QueryClientProvider>,
  );
}

type ClaudeAuthOverride = { loggedIn?: boolean; hasAnthropicApiKey?: boolean };

function installFetchMock(opts: {
  settings?: typeof settingsPayload;
  claudeAuth?: ClaudeAuthOverride;
  unavailable?: Record<string, string>;
} = {}) {
  let currentSettings = structuredClone(opts.settings ?? settingsPayload);
  const claudeAuth = opts.claudeAuth ?? { loggedIn: false, hasAnthropicApiKey: false };

  global.fetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
    const url = input.toString();
    if (url === '/api/settings' && init?.method === 'PUT') {
      currentSettings = JSON.parse(String(init.body));
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true }) } as Response);
    }
    if (url === '/api/settings') {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve(currentSettings),
      } as Response);
    }
    if (url === '/api/settings/available-models') {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          anthropic: [
            { id: 'claude-opus-4-7', name: 'Claude Opus 4.7', costPer1MTokens: 45 },
            { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', costPer1MTokens: 15 },
          ],
          kimi: [
            { id: 'kimi-k2.6-flash', name: 'Kimi K2.6 Flash', costPer1MTokens: 1 },
          ],
          mimo: [
            { id: 'mimo-vl', name: 'MiMo VL', costPer1MTokens: 1 },
          ],
          dashscope: [
            { id: 'qwen3-max', name: 'Qwen3 Max', costPer1MTokens: 2 },
          ],
          ...(opts.unavailable ? { xai: [{ id: 'grok-5-beta', name: 'Grok 5 (beta)', costPer1MTokens: 2 }] } : {}),
        }),
      } as Response);
    }
    if (url === '/api/settings/model-access' && opts.unavailable) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ unavailable: opts.unavailable }) } as Response);
    }
    if (url === '/api/settings/claude-auth') {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve(claudeAuth),
      } as Response);
    }
    return Promise.resolve({ ok: false, text: () => Promise.resolve('not found') } as Response);
  }) as unknown as typeof fetch;
}

describe('RolesPanel', () => {
  beforeEach(() => {
    installFetchMock();
  });

  it('disables a model the saved key cannot use, and still shows it where it is stored (PAN-8570)', async () => {
    const reason = 'Not available for this xAI key. Needs beta access from xAI: the model list of this key does not have grok-5-beta.';
    const settings = structuredClone(settingsPayload);
    settings.roles.flywheel.model = 'grok-5-beta';
    installFetchMock({ settings, unavailable: { 'grok-5-beta': reason } });
    renderPanel();

    const name = `Grok 5 (beta) — ${reason}`;
    const option = async (role: string) => within(await screen.findByLabelText(role)).findByRole('option', { name });
    expect(await option('Plan model')).toBeDisabled();
    expect(await option('Flywheel model')).toBeEnabled();
    expect(screen.getByLabelText('Flywheel model')).toHaveValue('grok-5-beta');
  });

  it('renders role cards in order with workhorse, specific model, and flywheel choices', async () => {
    renderPanel();

    const cards = await screen.findAllByTestId('role-card');
    expect(cards).toHaveLength(8);
    expect(cards.map((card) => within(card).getByRole('heading', { level: 4 }).textContent)).toEqual([
      'Plan',
      'Work',
      'Strike',
      'Review',
      'Test',
      'Ship',
      'Flywheel',
      'Sequencer',
    ]);

    expect(screen.getByLabelText('Plan model')).toHaveValue('workhorse:expensive');
    expect(screen.getByLabelText('Work model')).toHaveValue('workhorse:mid');
    expect(screen.getByLabelText('Test model')).toHaveValue('workhorse:mid');
    expect(screen.getByLabelText('Ship model')).toHaveValue('workhorse:mid');
    expect(screen.getByLabelText('Flywheel model')).toHaveValue('claude-opus-4-7');
    expect(screen.getByLabelText('Flywheel effort')).toHaveValue('high');
    expect(screen.getByLabelText('Flywheel max agents')).toHaveValue(8);
    expect(screen.getByLabelText('Flywheel scope')).toHaveValue('pan-only');
    expect(screen.getByText(/Max agents applies on the next tick — no restart needed\./)).toBeInTheDocument();
    expect(screen.getByText(
      /Effort applies the next time the Flywheel starts; a paused Flywheel resumes at the effort it started with\./,
    )).toBeInTheDocument();
    expect(screen.getAllByText('Expensive (claude-opus-4-7)').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Claude Opus 4.7').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Kimi K2.6 Flash').length).toBeGreaterThan(0);
    expect(screen.getAllByText('MiMo VL').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Qwen3 Max').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Default: Workhorse: Expensive')[0]).toHaveAttribute(
      'title',
      'Workhorse: Expensive = claude-opus-4-7',
    );
    expect(screen.getAllByText('Resolved: claude-opus-4-7').length).toBeGreaterThan(0);
    expect(screen.getAllByRole('alert')[0]).toHaveTextContent('Anthropic is not configured');
  });

  it('does not render a per-role harness select — harness is provider-default-only (PAN-1984)', async () => {
    renderPanel();

    await screen.findAllByTestId('role-card');
    // Harness is derived from each role's model provider; the per-role harness chooser was
    // removed so the operator can no longer pick a harness that the backend would ignore.
    for (const role of ['Plan', 'Work', 'Strike', 'Review', 'Test', 'Ship', 'Flywheel', 'Sequencer']) {
      expect(screen.queryByLabelText(`${role} harness`)).toBeNull();
    }
    // The model chooser for each role remains.
    expect(screen.getByLabelText('Work model')).toBeInTheDocument();
  });

  it('expands the review card to show configured sub-role defaults; work has no sub-roles', async () => {
    const user = userEvent.setup();
    renderPanel();

    const cards = await screen.findAllByTestId('role-card');
    // work.inspect / work.inspect-deep were deleted with the inspect gate (#3927).
    expect(within(cards[1]).queryByRole('button', { name: /show sub-roles/i })).toBeNull();
    expect(screen.queryByLabelText('Work Inspect model')).toBeNull();

    await user.click(within(cards[3]).getByRole('button', { name: /show sub-roles/i }));
    expect(await screen.findByLabelText('Review Security model')).toHaveValue('workhorse:expensive');
    expect(screen.getByLabelText('Review Correctness model')).toHaveValue('workhorse:mid');
    expect(screen.getByLabelText('Review Performance model')).toHaveValue('workhorse:mid');
    expect(screen.getByLabelText('Review Requirements model')).toHaveValue('workhorse:mid');
    // review.synthesis is retired: the review parent writes the synthesis (#4131).
    expect(screen.queryByLabelText('Review Synthesis model')).toBeNull();
  });

  it('round-trips nested role edits through PUT /api/settings', async () => {
    const user = userEvent.setup();
    renderPanel();

    const cards = await screen.findAllByTestId('role-card');
    await user.click(within(cards[3]).getByRole('button', { name: /show sub-roles/i }));
    await user.selectOptions(await screen.findByLabelText('Review Security model'), 'kimi-k2.6-flash');

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith('/api/settings', expect.objectContaining({ method: 'PUT' }));
    });

    const putCall = vi.mocked(global.fetch).mock.calls.find(([url, init]) => (
      url.toString() === '/api/settings' && init?.method === 'PUT'
    ));
    const body = JSON.parse(putCall?.[1]?.body as string);
    expect(body.roles.review.sub.security.model).toBe('kimi-k2.6-flash');
    expect(body.roles.review.sub.correctness.model).toBe('workhorse:mid');
    expect(body.roles.plan.model).toBe('workhorse:expensive');
  });

  // PAN-4257 (settings-subrole-effort)
  it('ac1: choosing an effort on a sub-role writes it without touching the model', async () => {
    const user = userEvent.setup();
    renderPanel();

    const cards = await screen.findAllByTestId('role-card');
    await user.click(within(cards[3]).getByRole('button', { name: /show sub-roles/i }));
    await user.selectOptions(await screen.findByLabelText('Review Security effort'), 'low');

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith('/api/settings', expect.objectContaining({ method: 'PUT' }));
    });

    const putCall = vi.mocked(global.fetch).mock.calls.find(([url, init]) => (
      url.toString() === '/api/settings' && init?.method === 'PUT'
    ));
    const body = JSON.parse(putCall?.[1]?.body as string);
    expect(body.roles.review.sub.security.effort).toBe('low');
    expect(body.roles.review.sub.security.model).toBe('workhorse:expensive');
  });

  // PAN-4257 (settings-subrole-effort)
  it('ac2: choosing inherit clears a sub-role effort', async () => {
    const user = userEvent.setup();
    installFetchMock({
      settings: {
        ...settingsPayload,
        roles: {
          ...settingsPayload.roles,
          review: {
            ...settingsPayload.roles.review,
            sub: {
              ...settingsPayload.roles.review.sub,
              security: { model: 'workhorse:expensive', effort: 'low' },
            },
          },
        },
      } as unknown as typeof settingsPayload,
    });
    renderPanel();

    const cards = await screen.findAllByTestId('role-card');
    await user.click(within(cards[3]).getByRole('button', { name: /show sub-roles/i }));
    const effortSelect = await screen.findByLabelText('Review Security effort');
    expect(effortSelect).toHaveValue('low');
    await user.selectOptions(effortSelect, '');

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith('/api/settings', expect.objectContaining({ method: 'PUT' }));
    });

    const putCall = vi.mocked(global.fetch).mock.calls.find(([url, init]) => (
      url.toString() === '/api/settings' && init?.method === 'PUT'
    ));
    const body = JSON.parse(putCall?.[1]?.body as string);
    expect('effort' in body.roles.review.sub.security).toBe(false);
  });

  // PAN-1696 settings-scope-ux: the scope select and its copy must be reachable
  // without any expansion interaction — the flywheel config block is gated on
  // role.id === 'flywheel', not on isExpanded (which gates sub-roles only).
  it('renders the scope select and its help text with no expansion interaction (ac1)', async () => {
    renderPanel();

    await screen.findByLabelText('Flywheel scope');
    // Nothing was clicked: no "Show sub-roles" toggle, no card expansion.
    expect(screen.queryByText('Hide sub-roles')).not.toBeInTheDocument();

    expect(screen.getByTestId('flywheel-scope-help').textContent)
      .toBe("Orchestrate only the Overdeck repo's issues.");
    expect(screen.getByTestId('flywheel-scope-not-merge-train').textContent)
      .toMatch(/separate from whether the merge train is enabled for a project/);
  });

  it('describes the all-tracked-projects value once selected (ac1)', async () => {
    const user = userEvent.setup();
    renderPanel();

    await screen.findByLabelText('Flywheel scope');
    await user.selectOptions(screen.getByLabelText('Flywheel scope'), 'all-tracked-projects');

    await waitFor(() => expect(screen.getByTestId('flywheel-scope-help').textContent)
      .toBe('Inventory and adopt ready work across every registered project (same author/assignee safety rules).'));
  });

  it('states that scope applies at the next run start or resume (ac2)', async () => {
    renderPanel();

    await screen.findByLabelText('Flywheel scope');
    expect(screen.getByTestId('flywheel-scope-timing').textContent)
      .toMatch(/scope change applies at the next run start or resume/);
  });

  it('persists flywheel-specific settings and reloads the saved value', async () => {
    const user = userEvent.setup();
    renderPanel();

    await screen.findByLabelText('Flywheel scope');
    await user.selectOptions(screen.getByLabelText('Flywheel scope'), 'all-tracked-projects');

    await waitFor(() => {
      expect(screen.getByLabelText('Flywheel scope')).toHaveValue('all-tracked-projects');
    });

    const putCall = vi.mocked(global.fetch).mock.calls.findLast(([url, init]) => (
      url.toString() === '/api/settings' && init?.method === 'PUT'
    ));
    const body = JSON.parse(putCall?.[1]?.body as string);
    expect(body.roles.flywheel).toMatchObject({
      model: 'claude-opus-4-7',
      effort: 'high',
      maxAgents: 8,
      scope: 'all-tracked-projects',
    });
    expect(body.roles.flywheel).not.toHaveProperty('harness');
  });
});

describe('RolesPanel — Anthropic spend warning (regression PAN-1093 follow-up)', () => {
  const settingsWithAnthropicEnabled = structuredClone(settingsPayload);
  settingsWithAnthropicEnabled.models.providers.anthropic = true;

  it('does NOT warn when user is on Claude subscription (no ANTHROPIC_API_KEY)', async () => {
    installFetchMock({
      settings: settingsWithAnthropicEnabled,
      claudeAuth: { loggedIn: true, hasAnthropicApiKey: false },
    });
    renderPanel();

    await screen.findAllByTestId('role-card');
    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith('/api/settings/claude-auth');
    });
    await new Promise((r) => setTimeout(r, 0));

    expect(screen.queryByText(/will bill the Anthropic API/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/verify this is intentional for non-Anthropic budget control/i)).not.toBeInTheDocument();
  });

  it('DOES warn when ANTHROPIC_API_KEY is set (api-key auth)', async () => {
    installFetchMock({
      settings: settingsWithAnthropicEnabled,
      claudeAuth: { loggedIn: true, hasAnthropicApiKey: true },
    });
    renderPanel();

    await screen.findAllByTestId('role-card');
    const warnings = await screen.findAllByText(
      /Anthropic API key in use; this model will bill the Anthropic API\./i,
    );
    expect(warnings.length).toBeGreaterThan(0);
  });
});

describe('RolesPanel — review pipeline controls (PAN-1862 FR-10/FR-17)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  async function expandReviewCard() {
    renderPanel();
    await screen.findByText('Review');
    const toggle = screen.getAllByRole('button', { name: /sub-roles/i })
      .find((el) => el.getAttribute('aria-controls') === 'review-subroles');
    expect(toggle).toBeTruthy();
    fireEvent.click(toggle!);
  }

  it('shows the review mode selector and no full-mode banner in quick mode', async () => {
    installFetchMock(); // default: no mode set -> quick
    await expandReviewCard();

    const modeSelect = await screen.findByDisplayValue(/Quick — one reviewer/);
    expect(modeSelect).toBeInTheDocument();
    expect(screen.queryByTestId('review-model-uniformity-banner')).not.toBeInTheDocument();
  });

  it('full mode with MIXED reviewer models renders the red uniformity banner naming the models', async () => {
    const settings = structuredClone(settingsPayload);
    (settings.roles.review as Record<string, unknown>).mode = 'full';
    installFetchMock({ settings });
    await expandReviewCard();

    const banner = await screen.findByTestId('review-model-uniformity-banner');
    expect(banner.textContent).toContain('different models');
    expect(banner.textContent).toContain('cache sharing is disabled');
    expect(banner.textContent).toContain('security=claude-opus-4-7');
    expect(banner.textContent).toContain('correctness=claude-sonnet-4-6');
  });

  it('full mode with UNIFORM reviewer models renders no banner', async () => {
    const settings = structuredClone(settingsPayload);
    (settings.roles.review as Record<string, unknown>).mode = 'full';
    settings.roles.review.sub = {
      security: { model: 'workhorse:expensive' },
      correctness: { model: 'workhorse:expensive' },
      performance: { model: 'workhorse:expensive' },
      requirements: { model: 'workhorse:expensive' },
    };
    installFetchMock({ settings });
    await expandReviewCard();

    await screen.findByDisplayValue(/Full — four-reviewer convoy/);
    expect(screen.queryByTestId('review-model-uniformity-banner')).not.toBeInTheDocument();
  });

  it('shows no retired Synthesis sub-role and checks synthesis against the review model (#4131)', async () => {
    const settings = structuredClone(settingsPayload);
    (settings.roles.review as Record<string, unknown>).mode = 'full';
    settings.roles.review.model = 'workhorse:mid';
    settings.roles.review.sub = {
      security: { model: 'workhorse:expensive' },
      correctness: { model: 'workhorse:expensive' },
      performance: { model: 'workhorse:expensive' },
      requirements: { model: 'workhorse:expensive' },
    };
    installFetchMock({ settings });
    await expandReviewCard();

    const banner = await screen.findByTestId('review-model-uniformity-banner');
    expect(banner.textContent).toContain('synthesis=claude-sonnet-4-6');
    expect(screen.queryByLabelText('Review Synthesis model')).toBeNull();
  });
});

describe('RolesPanel on a retired model (PAN-8044)', () => {
  const puts = () => vi.mocked(global.fetch).mock.calls.filter(([, init]) => init?.method === 'PUT').map(([, init]) => JSON.parse(String(init!.body)));
  const settings = structuredClone(settingsPayload);
  settings.roles.review.model = 'grok-build-0.1';
  settings.roles.review.sub.security.model = 'gemini-4-argon';
  (settings.roles.work as { model: unknown }).model = [{ model: 'kimi-k2.6', weight: 60 }, { model: 'claude-opus-4-7', weight: 40 }];

  it('says so on the row, keeps the stored model selected, and saves the successor only on a click', async () => {
    const user = userEvent.setup();
    installFetchMock({ settings });
    renderPanel();

    const select = await screen.findByLabelText<HTMLSelectElement>('Review model');
    expect(select).toHaveValue('grok-build-0.1');
    expect(select.selectedOptions[0]).toHaveTextContent(/\(no longer offered\)$/);
    const card = screen.getAllByTestId('role-card')[3]!;
    expect(within(card).getByTestId('retired-model-notice')).toHaveTextContent('is no longer offered by xAI since 2026-11-19');
    expect(within(card).getByTestId('retired-model-notice').closest('label')).toBeNull();
    expect(within(card).getByText('Resolved: grok-4.7')).toBeInTheDocument();
    expect(puts()).toEqual([]);

    await user.click(within(card).getByRole('button', { name: 'Use Grok 4.7' }));
    await waitFor(() => expect(within(card).queryByTestId('retired-model-notice')).toBeNull());
    expect(puts()).toHaveLength(1);
    expect(puts()[0].roles.review.model).toBe('grok-4.7');
  });

  it('says so on a sub-role and on a weighted entry, and nowhere else', async () => {
    const user = userEvent.setup();
    installFetchMock({ settings });
    renderPanel();

    const cards = await screen.findAllByTestId('role-card');
    await user.click(within(cards[3]!).getByRole('button', { name: 'Show sub-roles' }));
    expect(within(cards[3]!).getAllByTestId('retired-model-notice').map((notice) => notice.textContent)).toEqual([
      expect.stringContaining('xAI'), expect.stringContaining('since 2026-12-15'),
    ]);
    expect(within(cards[1]!).getAllByTestId('retired-model-notice')).toHaveLength(1);
    // The other five roles hold a workhorse or a live model.
    expect(screen.getAllByTestId('retired-model-notice')).toHaveLength(3);

    await user.click(within(cards[1]!).getByRole('button', { name: 'Use Kimi K3.1 Pro' }));
    expect(screen.getByLabelText('Entry 1 model')).toHaveValue('k3.1-pro');
    expect(puts()).toEqual([]);
  });
});
