import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { modelCatalogChanged } from '../../../lib/modelCatalogRead';
import { Modal } from '../Modal';
import {
  HARNESS_OPTIONS,
  HarnessSelect,
  ModelSelect,
  PI_TOS_BLOCK_REASON,
  groupsForHarness,
  invalidateAvailableModelsCache,
  useAvailableModels,
  type HarnessPolicyDecisions,
  type ModelGroup,
} from './ModelPicker';

const groups: ModelGroup[] = [
  {
    provider: 'anthropic',
    label: 'Anthropic',
    models: [{ id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', provider: 'anthropic' }],
  },
  {
    provider: 'openai',
    label: 'OpenAI',
    models: [{ id: 'gpt-5.5', label: 'GPT-5.5', provider: 'openai' }],
  },
];

describe('shared ModelPicker branding', () => {
  it('renders registry provider logos in model group headers', async () => {
    const user = userEvent.setup();
    render(<ModelSelect value="claude-sonnet-4-6" onChange={vi.fn()} groups={groups} label="Model" />);

    await user.click(screen.getByRole('button', { name: /Claude Sonnet 4\.6/i }));

    expect(screen.getByLabelText('Anthropic logo')).toBeInTheDocument();
    expect(screen.getByLabelText('OpenAI logo')).toBeInTheDocument();
  });

  it('renders registry harness logos in harness options', async () => {
    const user = userEvent.setup();
    render(
      <HarnessSelect
        value="claude-code"
        onChange={vi.fn()}
        modelId="claude-sonnet-4-6"
      />,
    );

    expect(screen.getByLabelText('Claude Code logo')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Claude Code/i }));

    expect(screen.getAllByLabelText('Claude Code logo').length).toBeGreaterThan(1);
    expect(screen.getByLabelText('oh-my-pi logo')).toBeInTheDocument();
    expect(screen.getByLabelText('Codex logo')).toBeInTheDocument();
  });
});

describe('shared HarnessSelect blocked harness (PAN-2528)', () => {
  const BLOCK_REASON = PI_TOS_BLOCK_REASON;
  // The server emits a decision for every harness (PAN-4061); a missing key
  // is treated as not allowed, so fixtures mirror the full row.
  const blockedPolicy: HarnessPolicyDecisions = {
    'claude-sonnet-4-6': {
      ohmypi: { allowed: false, reason: BLOCK_REASON },
      'claude-code': { allowed: true },
      codex: { allowed: true },
      acp: { allowed: true },
      'kimi-code': { allowed: true },
      opencode: { allowed: true },
      muse: { allowed: true },
    },
  };

  it('disables the blocked ohmypi option with the inline reason visible (ac1, ac2)', async () => {
    const user = userEvent.setup();
    render(
      <HarnessSelect
        value="claude-code"
        onChange={vi.fn()}
        modelId="claude-sonnet-4-6"
        harnessPolicy={blockedPolicy}
      />,
    );

    await user.click(screen.getByRole('button', { name: /Claude Code/i }));

    const ohmypi = screen.getByRole('button', { name: /^oh-my-pi/i });
    // ac1: blocked option carries the disabled attribute
    expect(ohmypi).toBeDisabled();
    // ac2: the decision reason renders as visible inline text, not just title
    expect(within(ohmypi).getByText(BLOCK_REASON)).toBeInTheDocument();
    expect(ohmypi).toHaveAttribute('title', BLOCK_REASON);
  });

  it('clicking a blocked harness does not fire onChange (ac3)', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <HarnessSelect
        value="claude-code"
        onChange={onChange}
        modelId="claude-sonnet-4-6"
        harnessPolicy={blockedPolicy}
      />,
    );

    await user.click(screen.getByRole('button', { name: /Claude Code/i }));

    // fireEvent bypasses the user-event disabled-button guard so we exercise
    // the handleClick early-return path the disabled attribute would otherwise
    // short-circuit at the DOM layer.
    fireEvent.click(screen.getByRole('button', { name: /^oh-my-pi/i }));

    expect(onChange).not.toHaveBeenCalled();
  });

  it('clicking an allowed harness still fires onChange', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <HarnessSelect
        value="claude-code"
        onChange={onChange}
        modelId="claude-sonnet-4-6"
        harnessPolicy={blockedPolicy}
      />,
    );

    await user.click(screen.getByRole('button', { name: /Claude Code/i }));
    await user.click(screen.getByRole('button', { name: /^Codex/i }));

    expect(onChange).toHaveBeenCalledWith('codex');
  });
});

describe('Escape in an open list (PAN-8026)', () => {
  it.each([
    ['ModelSelect', <ModelSelect value="gpt-5.5" onChange={vi.fn()} groups={groups} label="Model" />, /GPT-5\.5/, /Claude Sonnet 4\.6/],
    ['HarnessSelect', <HarnessSelect value="claude-code" onChange={vi.fn()} modelId="claude-sonnet-4-6" />, /^Claude Code/, /Codex/],
  ])('%s: the first Escape closes the list, the second one closes the window', async (_name, picker, trigger, option) => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<Modal title="Start work" onClose={onClose}>{picker}</Modal>);

    await user.click(screen.getByRole('button', { name: trigger }));
    screen.getByRole('button', { name: option }).focus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('button', { name: option })).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: trigger })).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('shared ModelPicker labelId (PAN-4755 D11)', () => {
  it('ModelSelect with labelId renders no built-in label and names the trigger by the external label', () => {
    render(
      <>
        <span id="ext">Model</span>
        <ModelSelect labelId="ext" value="claude-sonnet-4-6" onChange={vi.fn()} groups={groups} label="Model" />
      </>,
    );

    expect(screen.getByRole('button', { name: /^Model / })).toBeInTheDocument();
    expect(screen.getAllByText('Model')).toHaveLength(1);
  });

  it('HarnessSelect with labelId renders no built-in label and names the trigger by the external label', () => {
    render(
      <>
        <span id="ext">Harness</span>
        <HarnessSelect labelId="ext" value="claude-code" onChange={vi.fn()} modelId="claude-sonnet-4-6" />
      </>,
    );

    expect(screen.getByRole('button', { name: /^Harness / })).toBeInTheDocument();
    expect(screen.getAllByText('Harness')).toHaveLength(1);
  });

  it('ModelSelect without labelId still renders its own label', () => {
    render(<ModelSelect value="claude-sonnet-4-6" onChange={vi.fn()} groups={groups} label="Model" />);
    expect(screen.getByText('Model')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Claude Sonnet 4\.6/i })).not.toHaveAttribute('aria-labelledby');
  });
});

describe('shared model list: OpenCode rows (PAN-4918 D-6a, D-9, D-10)', () => {
  const available = {
    opencode: [{ id: 'opencode/claude-sonnet-5', name: 'Claude Sonnet 5', costPer1MTokens: 3, harness: 'opencode' }],
    anthropic: [{ id: 'claude-sonnet-5', name: 'Claude Sonnet 5', costPer1MTokens: 3 }],
    openai: [{ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', costPer1MTokens: 2 }],
    'opencode-go': [{ id: 'opencode-go/kimi-k3', name: 'Kimi K3', costPer1MTokens: 1, harness: 'opencode' }],
  };

  function stubFetch() {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const body = url.startsWith('/api/settings/available-models') ? available
        : url.startsWith('/api/settings/openrouter/models') ? { models: [], favorites: [] }
          : url.startsWith('/api/settings/harness-policy') ? { decisions: {} }
            : url.startsWith('/api/settings/claude-auth') ? { loggedIn: true }
              : { models: {}, conversations: {} };
      return { json: async () => body } as Response;
    }));
  }

  function LoadedSelect({ onChange }: { onChange: (id: string, row?: unknown) => void }) {
    const { groups } = useAvailableModels();
    return <ModelSelect value="claude-sonnet-5" onChange={onChange} groups={groups} label="Model" />;
  }

  afterEach(() => {
    invalidateAvailableModelsCache();
    vi.unstubAllGlobals();
  });

  async function openLoadedList(onChange = vi.fn()) {
    stubFetch();
    invalidateAvailableModelsCache();
    const user = userEvent.setup();
    render(<LoadedSelect onChange={onChange} />);
    await waitFor(() => expect(screen.getByRole('button', { name: /Claude Sonnet 5/ })).toBeInTheDocument());
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledWith(expect.stringContaining('/api/settings/harness-policy'), expect.anything()));
    await user.click(screen.getByRole('button', { name: /Claude Sonnet 5/ }));
    return user;
  }

  it('(a) renders the provider groups before the OpenCode Zen and Go groups', async () => {
    await openLoadedList();
    const headers = ['Anthropic', 'OpenAI', 'OpenCode Zen', 'OpenCode Go'].map((label) => screen.getByText(label, { selector: 'span' }));
    for (let i = 1; i < headers.length; i += 1) {
      expect(headers[i - 1].compareDocumentPosition(headers[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it('(b) suffixes OpenCode rows with their group label', async () => {
    await openLoadedList();
    expect(screen.getByText('Claude Sonnet 5 — OpenCode Zen')).toBeInTheDocument();
    expect(screen.getByText('Kimi K3 — OpenCode Go')).toBeInTheDocument();
  });

  it('(c) passes the picked row, with its harness, to onChange', async () => {
    const onChange = vi.fn();
    const user = await openLoadedList(onChange);
    await user.click(screen.getByText('Claude Sonnet 5 — OpenCode Zen'));
    expect(onChange).toHaveBeenCalledWith('opencode/claude-sonnet-5', expect.objectContaining({ harness: 'opencode' }));
  });

  it('(d) shows the row of the selected harness when two rows share an id', () => {
    const shared: ModelGroup[] = [{
      provider: 'google',
      label: 'Google',
      models: [
        { id: 'gemini-4-neon', label: 'Gemini 4 Neon', provider: 'google' },
        { id: 'gemini-4-neon', label: 'Gemini 4 Neon — Antigravity', provider: 'google', harness: 'antigravity' },
      ],
    }];
    render(<ModelSelect value="gemini-4-neon" onChange={vi.fn()} groups={shared} label="Model" selectedHarness="antigravity" />);
    expect(screen.getByRole('button', { name: /Gemini 4 Neon — Antigravity/ })).toBeInTheDocument();
  });

  describe('with other pickers and saves (PAN-7440)', () => {
    const LISTS = ['available-models', 'harness-policy', 'openrouter/models'];
    /** The lists that were asked for, in order of name. */
    const asked = () => vi.mocked(globalThis.fetch).mock.calls.map(([url]) => LISTS.find((list) => String(url).includes(list))).filter(Boolean).sort();
    const picker = <LoadedSelect onChange={vi.fn()} />;

    it('asks for each list once', async () => {
      stubFetch();
      invalidateAvailableModelsCache();
      render(<>{picker}{picker}</>);
      await waitFor(() => expect(screen.getAllByRole('button', { name: /Claude Sonnet 5/ })).toHaveLength(2));
      expect(asked()).toEqual(LISTS);
    });

    it('asks again after a save, and keeps the answer from after it, although the older one comes last', async () => {
      stubFetch();
      const served = globalThis.fetch;
      const lists: Array<(name: string) => void> = [];
      vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => (url.includes('available-models')
        ? new Promise((resolve) => { lists.push((name) => resolve({ json: async () => ({ anthropic: [{ id: 'claude-sonnet-5', name, costPer1MTokens: 3 }] }) })); })
        : served(url, init))));

      invalidateAvailableModelsCache();
      const before = render(picker);
      await waitFor(() => expect(lists).toHaveLength(1));
      before.unmount();
      invalidateAvailableModelsCache(); // the save
      const after = render(picker);
      await waitFor(() => expect(lists).toHaveLength(2));
      lists[1]!('Saved state');
      expect(await screen.findByRole('button', { name: /Saved state/ })).toBeInTheDocument();
      after.unmount();

      lists[0]!('Old state');
      await new Promise((resolve) => setTimeout(resolve, 0));
      render(picker);
      expect(await screen.findByRole('button', { name: /Saved state/ })).toBeInTheDocument();
      expect(lists).toHaveLength(2);
    });

    describe('that are mounted while the models change (PAN-8267)', () => {
      const settled = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      const named = (name: string) => ({ json: async () => ({ anthropic: [{ id: 'claude-sonnet-5', name, costPer1MTokens: 3 }] }) });
      /** Serves the other lists as `stubFetch`, and holds each request for the models. */
      const holdModels = () => {
        stubFetch();
        const served = globalThis.fetch;
        const lists: Array<(name: string) => void> = [];
        vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => (url.includes('available-models')
          ? new Promise((resolve) => { lists.push((name) => resolve(named(name))); })
          : served(url, init))));
        invalidateAvailableModelsCache();
        return lists;
      };

      it('show the new models, with one request for each list', async () => {
        const lists = holdModels();
        render(<>{picker}{picker}</>);
        await waitFor(() => expect(lists).toHaveLength(1));
        lists[0]!('First name');
        expect(await screen.findAllByRole('button', { name: /First name/ })).toHaveLength(2);
        vi.mocked(globalThis.fetch).mockClear();
        act(() => modelCatalogChanged());
        await waitFor(() => expect(lists).toHaveLength(2));
        lists[1]!('Second name');
        expect(await screen.findAllByRole('button', { name: /Second name/ })).toHaveLength(2);
        expect(asked()).toEqual(LISTS);
      });

      it('keep the newer list when an older load ends last', async () => {
        const lists = holdModels();
        render(picker);
        await waitFor(() => expect(lists).toHaveLength(1));
        act(() => modelCatalogChanged());
        await waitFor(() => expect(lists).toHaveLength(2));
        lists[1]!('Newer name');
        expect(await screen.findByRole('button', { name: /Newer name/ })).toBeInTheDocument();
        lists[0]!('Older name');
        await settled();
        await settled();
        expect(screen.getByRole('button', { name: /Newer name/ })).toBeInTheDocument();
      });

      it('ask for nothing when only the caches are dropped', async () => {
        const lists = holdModels();
        render(picker);
        await waitFor(() => expect(lists).toHaveLength(1));
        lists[0]!('First name');
        await screen.findByRole('button', { name: /First name/ });
        vi.mocked(globalThis.fetch).mockClear();
        invalidateAvailableModelsCache();
        await settled();
        expect(globalThis.fetch).not.toHaveBeenCalled();
      });
    });
  });
});

describe('Gemini rows and harness (PAN-7431)', () => {
  const denied = { allowed: false, reason: 'Gemini models run only through Antigravity. Select the Antigravity harness.' };
  const geminiPolicy = {
    'gemini-4-neon': Object.fromEntries(HARNESS_OPTIONS.map(({ id }) => [id, id === 'antigravity' ? { allowed: true } : denied])),
    'claude-opus-5-5': Object.fromEntries(HARNESS_OPTIONS.map(({ id }) => [id, { allowed: true }])),
    'gemini-2.5-pro': Object.fromEntries(HARNESS_OPTIONS.map(({ id }) => [id, denied])),
  };

  it('HarnessSelect moves a denied harness to the first allowed one when claude-code is denied too', () => {
    const onChange = vi.fn();
    render(<HarnessSelect value="pi" onChange={onChange} modelId="gemini-4-neon" harnessPolicy={geminiPolicy} />);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('antigravity');
  });

  it('HarnessSelect does nothing when no harness is allowed', () => {
    const onChange = vi.fn();
    render(<HarnessSelect value="pi" onChange={onChange} modelId="gemini-2.5-pro" harnessPolicy={geminiPolicy} />);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('groupsForHarness keeps the rows a harness can launch and drops empty groups', () => {
    const groups = [
      { provider: 'google', label: 'Google', models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon — Antigravity', provider: 'google', harness: 'antigravity' as const }] },
      { provider: 'anthropic', label: 'Anthropic', models: [
        { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', provider: 'anthropic' },
        { id: 'claude-opus-5-5', label: 'Claude Opus 5.5 — Antigravity', provider: 'anthropic', harness: 'antigravity' as const },
      ] },
    ];
    expect(groupsForHarness(groups, 'claude-code', geminiPolicy)).toEqual([
      { provider: 'anthropic', label: 'Anthropic', models: [{ id: 'claude-opus-5-5', label: 'Claude Opus 5.5', provider: 'anthropic' }] },
    ]);
    expect(groupsForHarness(groups, 'antigravity', geminiPolicy).flatMap((group) => group.models)).toHaveLength(3);
  });
});

describe('shared model list: a model the saved key cannot use (PAN-8570)', () => {
  const REASON = 'Not available for this xAI key. Needs beta access from xAI: the model list of this key does not have grok-5-beta.';
  const xai: ModelGroup[] = [{
    provider: 'xai',
    label: 'xAI API (Grok)',
    models: [
      { id: 'grok-4.7', label: 'Grok 4.7', provider: 'xai', harness: 'pi' },
      { id: 'grok-5-beta', label: 'Grok 5 (beta)', provider: 'xai', harness: 'pi' },
    ],
  }];
  const renderList = (onChange: () => void) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><ModelSelect value="grok-4.7" onChange={onChange} groups={xai} label="Model" /></QueryClientProvider>);
  };

  afterEach(() => { vi.unstubAllGlobals(); });

  it('stays in the list with its reason and cannot be picked, and a closed list asks nothing', async () => {
    const fetchMock = vi.fn(async () => Response.json({ unavailable: { 'grok-5-beta': REASON } }));
    vi.stubGlobal('fetch', fetchMock);
    const onChange = vi.fn();
    const user = userEvent.setup();
    renderList(onChange);
    expect(fetchMock).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: /Grok 4\.7/ }));
    const row = await screen.findByRole('button', { name: /^Grok 5 \(beta\)/ });
    await waitFor(() => expect(row).toBeDisabled());
    expect(within(row).getByText(REASON)).toBeInTheDocument();
    await user.click(row);

    expect(onChange).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith('/api/settings/model-access');
  });

  it.each([
    ['is not there yet', () => new Promise<Response>(() => {})],
    ['failed', async () => new Response('no', { status: 500 })],
  ])('keeps every model selectable while the answer %s', async (_name, answer) => {
    vi.stubGlobal('fetch', vi.fn(answer));
    const onChange = vi.fn();
    const user = userEvent.setup();
    renderList(onChange);

    await user.click(screen.getByRole('button', { name: /Grok 4\.7/ }));
    await user.click(screen.getByRole('button', { name: /^Grok 5 \(beta\)/ }));

    expect(onChange).toHaveBeenCalledWith('grok-5-beta', xai[0]!.models[1]);
  });
});
