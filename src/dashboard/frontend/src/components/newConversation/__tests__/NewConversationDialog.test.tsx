/** PAN-4486 WI-10: the new-conversation options dialog, its store and host. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

// PAN-4918: the stored pair and the harness policy vary per test.
const mocks = vi.hoisted(() => ({
  storedModel: 'claude-opus-5-5',
  storedHarness: 'claude-code',
  harnessPolicy: {} as Record<string, Record<string, { allowed: boolean; reason?: string }>>,
}));

vi.mock('../../shared/ModelPicker', async () => {
  const actual = await vi.importActual<typeof import('../../shared/ModelPicker')>('../../shared/ModelPicker');
  const { useEffect } = await import('react');
  type Row = import('../../shared/ModelPicker').PickerModel;
  type Group = import('../../shared/ModelPicker').ModelGroup;
  const groups: Group[] = [
    {
      provider: 'anthropic',
      label: 'Anthropic',
      models: [
        { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', provider: 'anthropic' },
        { id: 'claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5', provider: 'anthropic' },
        { id: 'claude-sonnet-5', label: 'Claude Sonnet 5', provider: 'anthropic' },
      ],
    },
    {
      provider: 'openai',
      label: 'OpenAI',
      models: [
        { id: 'gpt-5.5', label: 'GPT-5.5', provider: 'openai' },
        { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', provider: 'openai' },
      ],
    },
    {
      provider: 'opencode',
      label: 'OpenCode Zen',
      models: [{ id: 'opencode/claude-sonnet-5', label: 'Claude Sonnet 5 — OpenCode Zen', provider: 'opencode', harness: 'opencode' }],
    },
  ];
  return {
    canUsePickerHarness: actual.canUsePickerHarness,
    getProviderForPickerModel: actual.getProviderForPickerModel,
    useAvailableModels: () => ({ groups, harnessPolicy: mocks.harnessPolicy }),
    pickerEffortLevels: () => undefined,
    HARNESS_OPTIONS: [
      { id: 'claude-code', label: 'Claude Code', description: '' },
      { id: 'codex', label: 'Codex', description: '' },
      { id: 'opencode', label: 'OpenCode', description: '' },
    ],
    // The option key is "<id>|<harness>", so rows that share an id stay distinct; onChange gets the row.
    ModelSelect: ({ value, onChange, groups: shown }: { value: string; onChange: (id: string, row?: Row) => void; groups: Group[] }) => {
      const rows = shown.flatMap((group) => group.models);
      const key = (row: Row) => `${row.id}|${row.harness ?? ''}`;
      const current = rows.find((row) => row.id === value);
      return (
        <select
          aria-label="Model"
          data-groups={shown.map((group) => group.provider).join(',')}
          value={current ? key(current) : value}
          onChange={(e) => {
            const row = rows.find((r) => key(r) === e.target.value);
            onChange(row?.id ?? e.target.value, row);
          }}
        >
          {!current && <option value={value}>{value}</option>}
          {rows.map((row) => <option key={key(row)} value={key(row)}>{row.label}</option>)}
        </select>
      );
    },
    // Like the real HarnessSelect, re-sends claude-code when policy denies the shown pair.
    HarnessSelect: ({ value, onChange, modelId, harnessPolicy }: {
      value: string; onChange: (h: string) => void; modelId: string; harnessPolicy?: import('../../shared/ModelPicker').HarnessPolicyDecisions;
    }) => {
      useEffect(() => {
        if (!actual.canUsePickerHarness(value as never, modelId, harnessPolicy).allowed) onChange('claude-code');
      }, [value, modelId, harnessPolicy, onChange]);
      return (
        <select aria-label="Harness" value={value} onChange={(e) => onChange(e.target.value)}>
          <option value="claude-code">Claude Code</option>
          <option value="codex">Codex</option>
          <option value="opencode">OpenCode</option>
        </select>
      );
    },
  };
});

vi.mock('../../chat/ModelPicker', () => ({
  loadStoredModel: () => mocks.storedModel,
  loadStoredHarness: () => mocks.storedHarness,
  MODEL_EFFORT_SUPPORT: {
    'claude-opus-5-5': ['low', 'medium', 'high', 'xhigh', 'max'],
    'claude-haiku-4-5-20251001': [],
    'claude-sonnet-5': ['low', 'medium', 'high'],
    'gpt-6.3-astra': [],
  },
}));

vi.mock('../../CommandDeck/ZoneCOverviewTabs/queries', async () => ({
  ...await vi.importActual<typeof import('../../CommandDeck/ZoneCOverviewTabs/queries')>('../../CommandDeck/ZoneCOverviewTabs/queries'),
  useSettingsQuery: () => ({
    data: { models: { provider_default_harnesses: { anthropic: 'claude-code', openai: 'codex', opencode: 'opencode' } } },
    isFetched: true,
  }),
}));

import { useDashboardStore } from '../../../lib/store';
import { NewConversationDialogHost } from '../NewConversationDialog';
import { openNewConversationDialog, useNewConversationDialogStore } from '../newConversationDialogStore';
import styles from '../NewConversationDialog.module.css';
import { readFirstMessage, resetFirstMessages } from '../../../lib/firstMessage';
import { loadDraft } from '../../../lib/composerDraft';
import { getConversationAttachments, resetComposerStore } from '../../../lib/composerStore';
import { draftIdFor, resetFirstMessageDrafts } from '../../../lib/firstMessageDraft';
import { takePendingComposerCommand } from '../../../lib/pendingComposerCommand';
import { FakeUploadXhr } from '../../../test-utils/fakeUploadXhr';
import { writeInEditor } from '../../../test-utils/promptEditor';

const PROJECTS = [
  { key: 'overdeck', name: 'Overdeck', path: '/home/me/Projects/overdeck' },
  { key: 'myapp', name: 'Display Name', path: '/home/me/Projects/myapp' },
];

const message = () => screen.getByLabelText('First message');

let posts: Array<Record<string, unknown>>;
let postResponse: { ok: boolean; body: unknown };

function mockApi() {
  posts = [];
  postResponse = { ok: true, body: { id: 77, name: 'swift-otter' } };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST' && url === '/api/conversations') {
      posts.push(JSON.parse(String(init.body)));
      return { ok: postResponse.ok, status: postResponse.ok ? 201 : 400, json: async () => postResponse.body };
    }
    if (url === '/api/registered-projects') return { ok: true, status: 200, json: async () => PROJECTS };
    if (url.startsWith('/api/effort/default')) {
      return { ok: true, status: 200, json: async () => ({ effort: 'high', source: 'default', requested: 'high', clamped: false }) };
    }
    if (url.startsWith('/api/skills/overrides')) {
      return {
        ok: true, status: 200,
        json: async () => ({ skills: [{ name: 'grilling', core: false, enabled: true, source: 'default', origin: 'personal' }], packs: [] }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  }));
}

function renderHost() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <NewConversationDialogHost />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mockApi();
  localStorage.clear();
  mocks.storedModel = 'claude-opus-5-5';
  mocks.storedHarness = 'claude-code';
  mocks.harnessPolicy = {};
  useNewConversationDialogStore.setState({ open: false, projectKey: undefined });
  useDashboardStore.setState({
    issuesRaw: [{ id: 'PAN-1', identifier: 'PAN-1', title: 'First issue', status: 'Todo', priority: 0, labels: [] }],
  } as Parameters<typeof useDashboardStore.setState>[0]);
});

afterEach(() => {
  // Unmount before restoring fetch: afterEach hooks run in reverse order, so
  // Testing Library's own cleanup runs after this one. A still-mounted dialog
  // can start a skills query (e.g. ?project=myapp after the project preset)
  // between the unstub and that cleanup, and the setup file's network guard
  // records it as an unexpected request.
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
  resetFirstMessages();
  resetFirstMessageDrafts();
  resetComposerStore();
});

describe('NewConversationDialog', () => {
  it('renders nothing until opened, then presets the project by display name to its key', async () => {
    renderHost();
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => openNewConversationDialog({ projectKey: 'Display Name' }));
    const dialog = await screen.findByRole('dialog', { name: 'New conversation' });
    await waitFor(() => expect((within(dialog).getByLabelText('Project') as HTMLSelectElement).value).toBe('myapp'));
    expect((screen.getByLabelText('Working directory') as HTMLInputElement).value).toBe('/home/me/Projects/myapp');
  });

  it('opens with the preset folder, issue and first message (PAN-7274)', async () => {
    renderHost();
    act(() => openNewConversationDialog({ projectKey: 'myapp', cwd: '/home/me/Projects/myapp/workspaces/feature-app-7', issueId: 'APP-7', message: 'Read the feedback' }));
    const dialog = await screen.findByRole('dialog', { name: 'New conversation' });
    await waitFor(() => expect((within(dialog).getByLabelText('Project') as HTMLSelectElement).value).toBe('myapp'));
    expect((screen.getByLabelText('Working directory') as HTMLInputElement).value).toBe('/home/me/Projects/myapp/workspaces/feature-app-7');
    expect(message()).toHaveTextContent('Read the feedback');
    expect(dialog).toHaveTextContent('APP-7');
  });

  it('renders five sections in order', async () => {
    act(() => openNewConversationDialog());
    renderHost();
    await screen.findByRole('dialog');
    const headings = screen.getAllByRole('heading', { level: 3 });
    expect(headings.map((h) => h.textContent)).toEqual([
      'Where it runs',
      'Agent',
      expect.stringMatching(/^Task/),
      'Context',
      'Skills',
    ]);
    expect(headings[2]?.textContent).toContain('Both optional');
    for (const heading of headings) {
      expect(heading.closest('section')).toHaveClass(styles.section);
    }
  });

  it('the First message placeholder reads "Sent as soon as the conversation starts"', async () => {
    act(() => openNewConversationDialog());
    renderHost();
    await screen.findByRole('dialog');
    expect(screen.getByLabelText('First message')).toHaveAttribute('aria-placeholder', 'Sent as soon as the conversation starts');
  });

  it('the linked-issue combobox is named by the Linked issue section label', async () => {
    act(() => openNewConversationDialog());
    renderHost();
    expect(await screen.findByRole('combobox', { name: 'Linked issue' })).toBeTruthy();
  });

  it('shows the resolved default effort with its source', async () => {
    act(() => openNewConversationDialog());
    renderHost();
    expect(await screen.findByText('Default: high (default)')).toBeTruthy();
    const group = screen.getByRole('radiogroup', { name: 'Effort' });
    const high = within(group).getByRole('radio', { name: 'high' });
    await waitFor(() => expect(high).toHaveAttribute('aria-checked', 'true'));
    expect(high).toHaveAttribute('data-default', 'true');
  });

  it('no effort level is checked before the default resolves', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/effort/default')) return new Promise<Response>(() => {});
      if (init?.method === 'POST' && url === '/api/conversations') {
        posts.push(JSON.parse(String(init.body)));
        return { ok: postResponse.ok, status: postResponse.ok ? 201 : 400, json: async () => postResponse.body };
      }
      if (url === '/api/registered-projects') return { ok: true, status: 200, json: async () => PROJECTS };
      if (url.startsWith('/api/skills/overrides')) {
        return { ok: true, status: 200, json: async () => ({ skills: [], packs: [] }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }));
    act(() => openNewConversationDialog());
    renderHost();
    const group = await screen.findByRole('radiogroup', { name: 'Effort' });
    for (const radio of within(group).getAllByRole('radio')) expect(radio).toHaveAttribute('aria-checked', 'false');
  });

  it('a picked effort the new model lacks falls back to the default', async () => {
    act(() => openNewConversationDialog());
    renderHost();
    await screen.findByText('Default: high (default)');
    const group = screen.getByRole('radiogroup', { name: 'Effort' });
    fireEvent.click(within(group).getByRole('radio', { name: 'max' }));
    expect(within(group).getByRole('radio', { name: 'max' })).toHaveAttribute('aria-checked', 'true');

    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'claude-sonnet-5|' } });
    await waitFor(() => expect(within(group).getByRole('radio', { name: 'high' })).toHaveAttribute('aria-checked', 'true'));
    expect(within(group).queryByRole('radio', { name: 'max' })).toBeNull();
  });

  it('the footer summary reads model, harness, effort and project and updates live', async () => {
    act(() => openNewConversationDialog({ projectKey: 'overdeck' }));
    renderHost();
    await waitFor(() => expect((screen.getByLabelText('Project') as HTMLSelectElement).value).toBe('overdeck'));
    await screen.findByText('Default: high (default)');
    const summary = () => document.querySelector('[data-component="new-conversation-summary"]')?.textContent;
    await waitFor(() => expect(summary()).toBe('claude-opus-5-5 · Claude Code · high · overdeck'));

    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Effort' })).getByRole('radio', { name: 'low' }));
    expect(summary()).toBe('claude-opus-5-5 · Claude Code · low · overdeck');

    fireEvent.change(screen.getByLabelText('Project'), { target: { value: '' } });
    expect(summary()).toBe('claude-opus-5-5 · Claude Code · low · No project');

    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'claude-haiku-4-5-20251001|' } });
    expect(summary()).toBe('claude-haiku-4-5-20251001 · Claude Code · No project');
  });

  it('POSTs every chosen field', async () => {
    act(() => openNewConversationDialog({ projectKey: 'overdeck' }));
    renderHost();
    await waitFor(() => expect((screen.getByLabelText('Project') as HTMLSelectElement).value).toBe('overdeck'));
    await screen.findByText('Default: high (default)');
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Effort' })).getByRole('radio', { name: 'xhigh' }));
    fireEvent.click(screen.getByRole('switch', { name: 'No context' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Customize' }));
    fireEvent.click(await screen.findByRole('button', { name: /^Personal/ }));
    const skills = screen.getByRole('radiogroup', { name: 'grilling' });
    fireEvent.click(within(skills).getByRole('radio', { name: 'Off' }));
    const picker = screen.getByRole('combobox', { name: 'Linked issue' });
    fireEvent.change(picker, { target: { value: 'PAN-1' } });
    fireEvent.keyDown(picker, { key: 'Enter' });
    writeInEditor(await screen.findByLabelText('First message'), '  hello  ');
    const pushState = vi.spyOn(window.history, 'pushState');
    fireEvent.click(screen.getByRole('button', { name: 'Create conversation' }));

    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({
      model: 'claude-opus-5-5',
      harness: 'claude-code',
      projectKey: 'overdeck',
      effort: 'xhigh',
      bareContext: true,
      skillOverrides: { grilling: false },
      issueId: 'PAN-1',
      message: 'hello',
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(pushState).toHaveBeenCalledWith({}, '', '/conv/77');
    pushState.mockRestore();
  });

  it('collapses skills to a summary line', async () => {
    act(() => openNewConversationDialog());
    renderHost();
    await screen.findByText('1 of 1 skills on');
    expect(screen.getByText('· inherited from project and global settings, no overrides')).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'Filter skills' })).toBeNull();
  });

  it('Customize is reachable and reveals the inline error when the skills fetch fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/registered-projects') return { ok: true, status: 200, json: async () => PROJECTS };
      if (url.startsWith('/api/effort/default')) {
        return { ok: true, status: 200, json: async () => ({ effort: 'high', source: 'default', requested: 'high', clamped: false }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }));
    act(() => openNewConversationDialog());
    renderHost();
    const customize = await screen.findByRole('button', { name: 'Customize' });
    const panel = document.getElementById(customize.getAttribute('aria-controls') ?? '');
    expect(panel).toHaveAttribute('hidden');
    fireEvent.click(customize);
    expect(screen.getByRole('button', { name: 'Done' })).toBeTruthy();
    expect(panel).not.toHaveAttribute('hidden');
  });

  it('Customize reveals the skills field and the summary counts the override', async () => {
    act(() => openNewConversationDialog());
    renderHost();
    await screen.findByText('1 of 1 skills on');
    fireEvent.click(screen.getByRole('button', { name: 'Customize' }));
    expect(screen.getByRole('button', { name: 'Done' })).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: /^Personal/ }));
    const skills = screen.getByRole('radiogroup', { name: 'grilling' });
    fireEvent.click(within(skills).getByRole('radio', { name: 'Off' }));
    expect(await screen.findByText('0 of 1 skills on')).toBeTruthy();
    expect(screen.getByText('· 1 override in this conversation')).toBeTruthy();
  });

  it('fetches skill overrides once', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/registered-projects') return { ok: true, status: 200, json: async () => PROJECTS };
      if (url.startsWith('/api/effort/default')) {
        return { ok: true, status: 200, json: async () => ({ effort: 'high', source: 'default', requested: 'high', clamped: false }) };
      }
      if (url.startsWith('/api/skills/overrides')) {
        return {
          ok: true, status: 200,
          json: async () => ({ skills: [{ name: 'grilling', core: false, enabled: true, source: 'default', origin: 'personal' }], packs: [] }),
        };
      }
      if (init?.method === 'POST' && url === '/api/conversations') {
        posts.push(JSON.parse(String(init.body)));
        return { ok: postResponse.ok, status: postResponse.ok ? 201 : 400, json: async () => postResponse.body };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });
    vi.stubGlobal('fetch', fetchMock);
    act(() => openNewConversationDialog());
    renderHost();
    await screen.findByText('1 of 1 skills on');
    fireEvent.click(screen.getByRole('button', { name: 'Customize' }));
    await screen.findByRole('button', { name: /^Personal/ });
    const overridesCalls = fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/api/skills/overrides'));
    expect(overridesCalls).toHaveLength(1);
  });

  it('sends a cwd only when it differs from the project path', async () => {
    act(() => openNewConversationDialog({ projectKey: 'overdeck' }));
    renderHost();
    await waitFor(() => expect((screen.getByLabelText('Project') as HTMLSelectElement).value).toBe('overdeck'));
    fireEvent.change(screen.getByLabelText('Working directory'), { target: { value: '/home/me/Projects/overdeck/packages/web' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create conversation' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({ projectKey: 'overdeck', cwd: '/home/me/Projects/overdeck/packages/web' });
  });

  it('never writes the sidebar localStorage choices', async () => {
    localStorage.setItem('conv-composer-model', 'claude-sonnet-5');
    localStorage.setItem('conv-composer-harness', 'claude-code');
    localStorage.setItem('conv-composer-effort', 'medium');
    localStorage.setItem('overdeck.commandDeck.newConversationContext', '{"bareContext":false,"skipClaudeMd":false}');
    const before = { ...localStorage };
    act(() => openNewConversationDialog());
    renderHost();
    await screen.findByText('Default: high (default)');
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'gpt-5.5|' } });
    fireEvent.change(screen.getByLabelText('Harness'), { target: { value: 'codex' } });
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Effort' })).getByRole('radio', { name: 'low' }));
    fireEvent.click(screen.getByRole('switch', { name: 'No context' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create conversation' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect({ ...localStorage }).toEqual(before);
  });

  it('hides Skip CLAUDE.md for codex and omits effort for a model without effort', async () => {
    act(() => openNewConversationDialog());
    renderHost();
    expect(await screen.findByRole('switch', { name: 'Skip CLAUDE.md' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Harness'), { target: { value: 'codex' } });
    expect(screen.queryByRole('switch', { name: 'Skip CLAUDE.md' })).toBeNull();
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'gpt-6.3-astra|' } });
    expect(screen.getByText('Not supported by this model')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Create conversation' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({ model: 'gpt-6.3-astra', harness: 'codex' });
    expect(posts[0]).not.toHaveProperty('effort');
    expect(posts[0]).not.toHaveProperty('skipClaudeMd');
  });

  describe('harness and model pairing (PAN-4918)', () => {
    const note = () => document.querySelector('[data-component="pairing-note"]');
    const blocked = () => document.querySelector('[data-component="pair-blocked"]');
    const harnessValue = () => (screen.getByLabelText('Harness') as HTMLSelectElement).value;
    const summary = () => document.querySelector('[data-component="new-conversation-summary"]')?.textContent;

    it('(a) picking Codex on a Claude model switches to the first OpenAI model and says so', async () => {
      act(() => openNewConversationDialog());
      renderHost();
      await screen.findByText('Default: high (default)');
      fireEvent.change(screen.getByLabelText('Harness'), { target: { value: 'codex' } });
      expect(summary()).toMatch(/^gpt-5\.5 · Codex · /);
      expect(note()).toHaveAttribute('role', 'status');
      expect(note()?.textContent).toBe("Codex can't run Claude Opus 5.5, so the model is now GPT-5.5.");
      fireEvent.click(screen.getByRole('button', { name: 'Create conversation' }));
      await waitFor(() => expect(posts).toHaveLength(1));
      expect(posts[0]).toMatchObject({ model: 'gpt-5.5', harness: 'codex' });
    });

    it('(b) picking a Claude model on Codex moves the harness to Claude Code', async () => {
      act(() => openNewConversationDialog());
      renderHost();
      await screen.findByText('Default: high (default)');
      fireEvent.change(screen.getByLabelText('Harness'), { target: { value: 'codex' } });
      fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'claude-sonnet-5|' } });
      expect(harnessValue()).toBe('claude-code');
      expect(note()?.textContent).toBe('Claude Sonnet 5 runs on Claude Code, so the harness is now Claude Code.');
    });

    it('(c) picking an OpenCode row moves the harness to OpenCode', async () => {
      act(() => openNewConversationDialog());
      renderHost();
      await screen.findByText('Default: high (default)');
      fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'opencode/claude-sonnet-5|opencode' } });
      expect(harnessValue()).toBe('opencode');
      expect(note()?.textContent).toBe('Claude Sonnet 5 — OpenCode Zen runs on OpenCode, so the harness is now OpenCode.');
      fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'claude-sonnet-5|' } });
      expect(note()).toBeNull();
    });

    it('(d) a stored Claude model on Codex blocks Create and sends nothing', async () => {
      mocks.storedModel = 'claude-fable-5';
      mocks.storedHarness = 'codex';
      act(() => openNewConversationDialog());
      renderHost();
      await screen.findByRole('dialog');
      const create = screen.getByRole('button', { name: 'Create conversation' });
      expect(create).toBeDisabled();
      expect(blocked()?.textContent).toBe("Codex can't run claude-fable-5. Pick another model or harness.");
      expect(create).toHaveAttribute('aria-describedby', blocked()?.id);
      fireEvent.click(create);
      fireEvent.submit(create.closest('form') as HTMLFormElement);
      await act(async () => { await Promise.resolve(); });
      expect(posts).toHaveLength(0);
      expect(harnessValue()).toBe('codex');
    });

    it('(e) a stored pair the policy denies keeps its model and blocks Create', async () => {
      mocks.storedModel = 'opencode/claude-sonnet-5';
      mocks.storedHarness = 'claude-code';
      mocks.harnessPolicy = {
        'opencode/claude-sonnet-5': { 'claude-code': { allowed: false, reason: 'OpenCode model ids require the OpenCode harness' }, opencode: { allowed: true } },
      };
      act(() => openNewConversationDialog());
      renderHost();
      await screen.findByRole('dialog');
      await act(async () => { await Promise.resolve(); });
      expect(summary()).toMatch(/^opencode\/claude-sonnet-5 · Claude Code/);
      expect(screen.getByRole('button', { name: 'Create conversation' })).toBeDisabled();
      expect(note()).toBeNull();
    });

    it('lists the selected harness\'s own provider first', async () => {
      act(() => openNewConversationDialog());
      renderHost();
      await screen.findByRole('dialog');
      expect(screen.getByLabelText('Model')).toHaveAttribute('data-groups', 'anthropic,openai,opencode');
      fireEvent.change(screen.getByLabelText('Harness'), { target: { value: 'codex' } });
      expect(screen.getByLabelText('Model')).toHaveAttribute('data-groups', 'openai,anthropic,opencode');
    });
  });

  it('flips the No context switch on click', async () => {
    act(() => openNewConversationDialog());
    renderHost();
    const noContext = await screen.findByRole('switch', { name: 'No context' });
    expect(noContext).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(noContext);
    expect(noContext).toHaveAttribute('aria-checked', 'true');
  });

  // PAN-7143: the first message is kept in the browser until the transcript has it.
  it('stores the first message on this machine before the route changes', async () => {
    act(() => openNewConversationDialog());
    renderHost();
    writeInEditor(await screen.findByLabelText('First message'), '  line one\nline two  ');
    let storedAtNavigation: string | null | undefined;
    const pushState = vi.spyOn(window.history, 'pushState').mockImplementation(() => {
      storedAtNavigation = readFirstMessage('swift-otter')?.body ?? null;
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create conversation' }));
    await waitFor(() => expect(pushState).toHaveBeenCalledWith({}, '', '/conv/77'));
    expect(storedAtNavigation).toBe('line one\nline two');
    pushState.mockRestore();
  });

  it('stores no first message when the create fails', async () => {
    postResponse = { ok: false, body: { error: 'nope' } };
    act(() => openNewConversationDialog());
    renderHost();
    writeInEditor(await screen.findByLabelText('First message'), 'hello');
    fireEvent.click(screen.getByRole('button', { name: 'Create conversation' }));
    await screen.findByRole('alert');
    expect(Object.keys(localStorage).filter((key) => key.startsWith('overdeck:first-message:'))).toEqual([]);
  });

  it('shows a failed create inline and stays open', async () => {
    postResponse = { ok: false, body: { error: 'Invalid cwd: must be inside project overdeck' } };
    act(() => openNewConversationDialog());
    renderHost();
    fireEvent.click(await screen.findByRole('button', { name: 'Create conversation' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Invalid cwd: must be inside project overdeck');
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('shows the error above the footer', async () => {
    postResponse = { ok: false, body: { error: 'boom' } };
    act(() => openNewConversationDialog());
    renderHost();
    fireEvent.click(await screen.findByRole('button', { name: 'Create conversation' }));
    const alert = await screen.findByRole('alert');
    const panel = screen.getByRole('dialog');
    expect(panel.contains(alert)).toBe(true);

    // Among the panel's direct children, the one holding the scrolling body
    // controls (e.g. the Project field) must not be the one holding the
    // pinned alert — it renders as a sibling region, not inside the body.
    const projectField = screen.getByLabelText('Project');
    const bodyChild = Array.from(panel.children).find((child) => child.contains(projectField));
    expect(bodyChild).toBeTruthy();
    expect(bodyChild!.contains(alert)).toBe(false);
  });

  it('closes on Escape', async () => {
    act(() => openNewConversationDialog());
    renderHost();
    const dialog = await screen.findByRole('dialog');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(useNewConversationDialogStore.getState().open).toBe(false);
  });

  it('ac1/ac2 (PAN-4743): Fly (new VM) shows the starting status and button text, then navigates on success', async () => {
    let resolveFleet: ((value: { ok: boolean; status: number; json: () => Promise<unknown> }) => void) | null = null;
    const fleetPosts: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST' && url === '/api/fleet/conversations') {
        fleetPosts.push(JSON.parse(String(init.body)));
        return new Promise((resolve) => { resolveFleet = resolve; });
      }
      if (url === '/api/registered-projects') return { ok: true, status: 200, json: async () => PROJECTS };
      if (url.startsWith('/api/effort/default')) {
        return { ok: true, status: 200, json: async () => ({ effort: 'high', source: 'default', requested: 'high', clamped: false }) };
      }
      if (url.startsWith('/api/skills/overrides')) return { ok: true, status: 200, json: async () => ({ skills: [], packs: [] }) };
      return { ok: false, status: 404, json: async () => ({}) };
    }));
    act(() => openNewConversationDialog({ projectKey: 'overdeck' }));
    renderHost();
    await waitFor(() => expect((screen.getByLabelText('Project') as HTMLSelectElement).value).toBe('overdeck'));
    fireEvent.change(screen.getByLabelText('Machine'), { target: { value: 'fly' } });
    const pushState = vi.spyOn(window.history, 'pushState');
    fireEvent.click(screen.getByRole('button', { name: 'Create conversation' }));

    await waitFor(() => expect(screen.getByText('Starting a Fly machine. This takes a few minutes.')).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Create conversation' })).toHaveTextContent('Starting…');
    expect(fleetPosts).toHaveLength(1);
    expect(fleetPosts[0]).toMatchObject({ machine: 'fly', projectKey: 'overdeck' });

    act(() => resolveFleet!({
      ok: true, status: 201,
      json: async () => ({ conversation: '@env-fly/conv-1', machine: { environmentId: 'env-fly', label: 'fly-m1', self: false }, reason: 'Fly (new VM) → fly-m1 (iad)' }),
    }));
    await waitFor(() => expect(pushState).toHaveBeenCalledWith({}, '', '/conv/@env-fly/conv-1'));
    pushState.mockRestore();
  });

  it('Escape does nothing while submitting', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST' && url === '/api/conversations') return new Promise<Response>(() => {});
      if (url === '/api/registered-projects') return { ok: true, status: 200, json: async () => PROJECTS };
      if (url.startsWith('/api/effort/default')) {
        return { ok: true, status: 200, json: async () => ({ effort: 'high', source: 'default', requested: 'high', clamped: false }) };
      }
      if (url.startsWith('/api/skills/overrides')) {
        return { ok: true, status: 200, json: async () => ({ skills: [], packs: [] }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }));
    act(() => openNewConversationDialog());
    renderHost();
    fireEvent.click(await screen.findByRole('button', { name: 'Create conversation' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create conversation' })).toBeDisabled());
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(useNewConversationDialogStore.getState().open).toBe(true);
  });
});

describe('NewConversationDialog first message (PAN-7493)', () => {
  const create = () => screen.getByRole('button', { name: 'Create conversation' });
  const enter = () => act(async () => { fireEvent.keyDown(message(), { key: 'Enter' }); });
  const machine = (value: string) => fireEvent.change(screen.getByLabelText('Machine'), { target: { value } });
  const open = async (preset?: Parameters<typeof openNewConversationDialog>[0]) => {
    act(() => openNewConversationDialog(preset));
    await screen.findByRole('dialog', { name: 'New conversation' });
    await waitFor(() => expect(create()).toBeEnabled());
  };
  // Escape is proven in tests/pan-7493-first-message-files.spec.ts: happy-dom's <form> is a proxy whose
  // contains() finds no descendant, so Modal ignores every key there.
  async function attach(name = 'shot.png'): Promise<void> {
    await act(async () => {
      fireEvent.change(screen.getByTestId('new-conversation-attach-input'), { target: { files: [new File(['x'], name, { type: 'image/png' })] } });
    });
    await act(async () => FakeUploadXhr.instances.at(-1)!.respond(200, JSON.stringify({ path: `/draft/${name}` })));
  }

  beforeEach(() => {
    FakeUploadXhr.instances = [];
    vi.stubGlobal('XMLHttpRequest', FakeUploadXhr);
  });

  it.each([
    ['Create', () => act(async () => { fireEvent.click(create()); })],
    ['Enter', enter],
  ])('%s sends the picture with the choices of the dialog, and keeps its moved path', async (_name, send) => {
    postResponse = { ok: true, body: { id: 77, name: 'swift-otter', attachments: ['/conv/swift-otter/shot.png'] } };
    renderHost();
    await open({ projectKey: 'overdeck' });
    await waitFor(() => expect(screen.getByRole('radio', { name: 'high' })).toBeChecked());
    fireEvent.click(screen.getByRole('switch', { name: 'No context' }));
    await attach();
    const draftId = draftIdFor('new-conversation:overdeck');
    writeInEditor(message(), 'What is this?');
    await send();

    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({
      model: 'claude-opus-5-5', harness: 'claude-code', projectKey: 'overdeck', effort: 'high', bareContext: true,
      message: 'What is this?', attachments: ['/draft/shot.png'], draftId,
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(readFirstMessage('swift-otter')).toMatchObject({ body: 'What is this?', attachments: ['/conv/swift-otter/shot.png'] });
  });

  it('keeps files on this machine: says so, sends nothing, and takes the text once they are gone', async () => {
    const fleet: unknown[] = [];
    const answer = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (url !== '/api/fleet/conversations') return answer(url, init);
      fleet.push(JSON.parse(String(init!.body)));
      return Response.json({ conversation: '@env-desk/conv-9', machine: {}, reason: null });
    });
    renderHost();
    await open();
    await attach();
    writeInEditor(message(), '/pan status');
    machine('auto');
    const line = 'Attached files stay on this machine. Remove them, or choose This machine.';
    expect(screen.getByText(line)).toBeInTheDocument();
    expect(create()).toBeDisabled();
    await enter();
    fireEvent.submit(screen.getByRole('dialog'));
    expect([posts, fleet]).toEqual([[], []]);

    machine('');
    expect(screen.queryByText(line)).toBeNull();
    expect(create()).toBeEnabled();

    machine('auto');
    fireEvent.click(screen.getByTitle('Remove shot.png'));
    expect(create()).toBeEnabled();
    await enter();
    await waitFor(() => expect(fleet).toHaveLength(1));
    expect(fleet[0]).toMatchObject({ machine: 'auto', message: '/pan status' });
    expect(posts).toEqual([]);
  });

  it('keeps text and file when it closes, per project, and opens empty after a create', async () => {
    renderHost();
    await open({ projectKey: 'overdeck' });
    await attach();
    writeInEditor(message(), 'kept');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    await open({ projectKey: 'myapp' });
    expect(message()).toHaveTextContent('');
    expect(screen.queryByText('shot.png')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();

    await open({ projectKey: 'overdeck' });
    expect(message()).toHaveTextContent('kept');
    expect(screen.getByText('shot.png')).toBeInTheDocument();
    await enter();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts).toHaveLength(1);
    expect(loadDraft('new-conversation:overdeck')).toBe('');

    await open({ projectKey: 'overdeck' });
    expect(message()).toHaveTextContent('');
    expect(screen.queryByText('shot.png')).toBeNull();
  });

  it('starts from a given message each time, without a kept file', async () => {
    renderHost();
    await open({ message: 'Work on APP-7' });
    await attach();
    writeInEditor(message(), 'Something else');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await open({ message: 'Work on APP-8' });
    expect(message()).toHaveTextContent('Work on APP-8');
    expect(screen.queryByText('shot.png')).toBeNull();
  });

  it('hands a /pan command to the new conversation, and refuses /handoff', async () => {
    renderHost();
    await open();
    writeInEditor(message(), '/handoff');
    await enter();
    expect(screen.getByRole('alert')).toHaveTextContent('/handoff works only inside a conversation that is already open.');
    expect(posts).toEqual([]);

    writeInEditor(message(), '/pan status');
    await enter();
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).not.toHaveProperty('message');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(loadDraft('swift-otter')).toBe('/pan status');
    expect(takePendingComposerCommand('swift-otter')).toBe('/pan status');
  });

  it('keeps text and file after a failed create', async () => {
    postResponse = { ok: false, body: { error: 'One or more attached files are unavailable' } };
    renderHost();
    await open();
    await attach();
    writeInEditor(message(), 'kept');
    await enter();
    expect(await screen.findByRole('alert')).toHaveTextContent('One or more attached files are unavailable');
    expect(message()).toHaveTextContent('kept');
    expect(getConversationAttachments(`home-draft:${draftIdFor('new-conversation:none')}`)).toHaveLength(1);
    expect(create()).toBeEnabled();
  });
});
