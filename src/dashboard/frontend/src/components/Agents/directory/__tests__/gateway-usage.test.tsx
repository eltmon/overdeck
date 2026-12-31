/** PAN-8204 WI-3: gateway usage in the Agents Directory, gateways in Settings, and a kept model in the picker. */
import type { DirectoryEntry, DirectoryGatewayUsage } from '@overdeck/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const useAgentDirectory = vi.hoisted(() => vi.fn());
vi.mock('../useAgentDirectory', () => ({ useAgentDirectory }));
vi.mock('../DirectoryTranscript', () => ({ DirectoryTranscript: () => null, agentSubagentTranscriptQueryKey: () => ['none'] }));

vi.mock('../../../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf' }),
}));

import { DialogProvider } from '../../../DialogProvider';
import { GatewaysPanel } from '../../../Settings/sections/GatewaysPanel';
import type { Gateway } from '../../../Settings/sections/gatewaysApi';
import { invalidateAvailableModelsCache, ModelSelect, useAvailableModels } from '../../../shared/ModelPicker';
import { AgentsDirectory } from '../AgentsDirectory';
import { UsageGateway } from '../gateway-usage';

const MODEL = 'custom:acme/vendor/nested/model';
const KEY = ['typed', 'key', 'x'.repeat(12)].join('-');

function withProviders(children: React.ReactNode) {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DialogProvider>{children}</DialogProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => window.history.replaceState(null, '', '/agents'));
afterEach(() => {
  vi.unstubAllGlobals();
  invalidateAvailableModelsCache();
});

describe('UsageGateway', () => {
  it.each<[string, DirectoryGatewayUsage, string]>([
    ['a reported amount', { tokens: { input: 12_300, output: 1_100 }, costUsd: 0.42, basis: 'reported' }, '12.3K in · 1.1K out · $0.42 reported'],
    ['an estimate below a cent', { tokens: { input: 900, output: 20 }, costUsd: 0.0042, basis: 'estimated' }, '900 in · 20 out · $0.0042 estimated'],
    ['a recorded zero', { tokens: { input: 900, output: 20 }, costUsd: 0, basis: 'reported' }, '900 in · 20 out · $0.00 reported'],
    ['a missing price', { tokens: { input: 900, output: 20 }, costUsd: null, basis: 'unknown' }, '900 in · 20 out · cost unknown'],
    ['missing usage', { tokens: null, costUsd: null, basis: 'unknown' }, 'tokens unknown · cost unknown'],
  ])('shows %s', (_name, usage, text) => {
    const { container } = render(<UsageGateway usage={usage} />);
    expect(container.textContent).toBe(text);
  });
});

describe('the Agents Directory', () => {
  const worker = (id: string, gatewayUsage: DirectoryGatewayUsage): DirectoryEntry => ({
    id, kind: 'agent', label: id, location: 'local', projectKey: 'overdeck', issueId: null, issueTitle: null, parentId: null, role: 'worker',
    harness: 'pi', model: MODEL, state: 'idle', startedAt: null, lastActivityAt: null, costUsd: gatewayUsage.costUsd, gatewayUsage, source: 'overdeck', transcript: null,
  });

  it('shows tokens, amount and the model with its gateway on a worker row and in its detail', () => {
    useAgentDirectory.mockReturnValue({
      data: { generatedAt: '', windowHours: 24, entries: [
        worker('worker-a', { tokens: { input: 2_000, output: 300 }, costUsd: 0, basis: 'reported' }),
        worker('worker-b', { tokens: null, costUsd: null, basis: 'unknown' }),
      ] },
      isLoading: false, isError: false,
    });
    // A worker's detail asks why it got the work (PAN-8208). This one has no delegation.
    const asked = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) !== '/api/agent-directory/log?workerId=worker-a&limit=1') throw new Error(`Unexpected request: ${String(input)}`);
      return Response.json({ records: [], nextCursor: null });
    });
    vi.stubGlobal('fetch', asked);
    withProviders(<AgentsDirectory />);
    const [first, second] = screen.getAllByRole('row');
    expect(first).toHaveTextContent('2.0K in · 300 out · $0.00 reported');
    expect(first).toHaveTextContent(MODEL);
    expect(second).toHaveTextContent('tokens unknown · cost unknown');
    expect(second).not.toHaveTextContent('$');
    expect(screen.getByRole('region', { name: 'Agent detail' })).toHaveTextContent('2.0K in · 300 out · $0.00 reported');
  });
});

describe('a gateway model in the picker', () => {
  function Picker({ onChange }: { onChange: (id: string) => void }) {
    const { groups } = useAvailableModels();
    return <ModelSelect value={MODEL} onChange={onChange} groups={groups} label="Model" />;
  }
  const answers = (custom: unknown[]) => vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('available-models')) return Response.json({ anthropic: [{ id: 'claude-opus-5-6', name: 'Claude Opus 5.6', costPer1MTokens: 12 }], custom });
    if (url.includes('openrouter/models')) return Response.json({ models: [], favorites: [] });
    if (url.includes('harness-policy')) return Response.json({ decisions: {} });
    return Response.json({});
  }));

  it('stays selected when the picker is opened again, and says that it has no price', async () => {
    answers([{ id: MODEL, name: 'vendor/nested/model — acme', costPer1MTokens: null }]);
    const onChange = vi.fn();
    const user = userEvent.setup();
    const first = render(<Picker onChange={onChange} />);
    await user.click(await screen.findByRole('button', { name: /vendor\/nested\/model — acme.*Pricing unavailable/ }));
    first.unmount();
    render(<Picker onChange={onChange} />);
    expect(await screen.findByRole('button', { name: /vendor\/nested\/model — acme/ })).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('stays selected while its gateway does not answer', async () => {
    answers([]);
    const onChange = vi.fn();
    render(<Picker onChange={onChange} />);
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    expect(await screen.findByRole('button', { name: MODEL })).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('Settings → Providers → Custom gateways', () => {
  const acme: Gateway = {
    name: 'acme', baseUrl: 'https://gateway.example.com/v1', keyRef: 'GATEWAY_ACME_KEY', hasKey: true, headers: { 'X-Title': 'Mine' },
    models: [{ id: 'vendor/nested/model', inputPricePer1M: 0, contextWindow: 64_000 }], status: { source: 'configured', modelCount: 1, rejected: 0 },
  };
  let sent: Array<{ name: string; gateway: Record<string, unknown> | null }>;
  function serve(gateways: Gateway[], refuse?: string): void {
    sent = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method !== 'PUT') return Response.json({ gateways, problems: [{ name: 'old', reason: 'baseUrl must use https://' }], allowedHeaders: ['HTTP-Referer', 'X-Title'] });
      expect(init.headers).toMatchObject({ 'x-overdeck-csrf-token': 'csrf' });
      sent.push(JSON.parse(String(init.body)));
      return refuse ? Response.json({ error: refuse }, { status: 400 }) : Response.json({ gateways: sent.at(-1)!.gateway ? [acme] : [], problems: [], allowedHeaders: [] });
    }));
  }

  it('adds one with a key and a priced model, and closes the form', async () => {
    serve([]);
    const user = userEvent.setup();
    withProviders(<GatewaysPanel />);
    expect(await screen.findByText('No gateways yet.')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('The entry old in config.yaml did not load: baseUrl must use https://.');
    await user.click(screen.getByRole('button', { name: 'Add gateway' }));
    const form = within(screen.getByRole('form', { name: 'New gateway' }));
    await user.type(form.getByLabelText(/^Name/), 'acme');
    await user.type(form.getByLabelText(/^Address/), 'http://localhost:8000/v1');
    expect(form.queryByText(/crosses your network unencrypted/)).toBeNull();
    await user.clear(form.getByLabelText(/^Address/));
    await user.type(form.getByLabelText(/^Address/), 'http://10.0.0.5:8000/v1');
    expect(form.getByText(/crosses your network unencrypted/)).toBeInTheDocument();
    await user.clear(form.getByLabelText(/^Address/));
    await user.type(form.getByLabelText(/^Address/), 'https://gateway.example.com/v1');
    expect(form.queryByText(/crosses your network unencrypted/)).toBeNull();
    await user.type(form.getByLabelText(/^Key/), KEY);
    await user.click(form.getByRole('button', { name: 'Add model' }));
    await user.type(form.getByLabelText('Model id'), 'vendor/nested/model');
    await user.type(form.getByLabelText('Input price of vendor/nested/model'), '0.5');
    await user.click(form.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('form')).toBeNull());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit acme' })).toHaveFocus());
    expect(sent).toEqual([{ name: 'acme', gateway: { baseUrl: 'https://gateway.example.com/v1', key: KEY, models: [{ id: 'vendor/nested/model', inputPricePer1M: 0.5 }] } }]);
  });

  it('shows the model of a saved gateway in a picker that is on the screen', async () => {
    serve([]);
    const settings = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('custom-gateways')) return settings(input, init);
      return Response.json(url.includes('available-models') && sent.length > 0 ? { custom: [{ id: MODEL, name: 'Saved model', costPer1MTokens: null }] } : {});
    }));
    function MountedPicker() {
      return <ModelSelect value={MODEL} onChange={() => {}} groups={useAvailableModels().groups} label="Role model" />;
    }
    const user = userEvent.setup();
    withProviders(<><GatewaysPanel /><MountedPicker /></>);
    expect(await screen.findByRole('button', { name: MODEL })).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Add gateway' }));
    await user.type(screen.getByLabelText(/^Name/), 'acme');
    await user.type(screen.getByLabelText(/^Address/), 'https://gateway.example.com/v1');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('button', { name: /^Saved model/ })).toBeInTheDocument();
  });

  it('keeps the stored key and every field that the form does not show', async () => {
    serve([acme]);
    const user = userEvent.setup();
    withProviders(<GatewaysPanel />);
    await user.click(await screen.findByRole('button', { name: 'Edit acme' }));
    const address = screen.getByLabelText(/^Address/);
    await user.clear(address);
    await user.type(address, 'https://other.example.com/v1');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.gateway).toEqual({ baseUrl: 'https://other.example.com/v1', keyRef: 'GATEWAY_ACME_KEY', headers: { 'X-Title': 'Mine' }, models: acme.models });
  });

  it('gives the focus back to the Edit button when the form closes', async () => {
    serve([acme]);
    const user = userEvent.setup();
    withProviders(<GatewaysPanel />);
    await user.click(await screen.findByRole('button', { name: 'Edit acme' }));
    expect(screen.getByLabelText(/^Address/)).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: 'Edit acme' })).toHaveFocus();
  });

  it('shows a refusal and keeps what was typed, and refuses a price that is no number itself', async () => {
    serve([acme], 'Custom gateway acme: baseUrl must use https://');
    const user = userEvent.setup();
    withProviders(<GatewaysPanel />);
    await user.click(await screen.findByRole('button', { name: 'Edit acme' }));
    const form = within(screen.getByRole('form', { name: 'Edit acme' }));
    await user.type(form.getByLabelText('Output price of vendor/nested/model'), 'free');
    await user.click(form.getByRole('button', { name: 'Save' }));
    expect(form.getByRole('alert')).toHaveTextContent('The price of vendor/nested/model must be a number of dollars');
    expect(sent).toEqual([]);
    await user.clear(form.getByLabelText('Output price of vendor/nested/model'));
    await user.click(form.getByRole('button', { name: 'Save' }));
    expect(await form.findByText('Custom gateway acme: baseUrl must use https://')).toBeInTheDocument();
    expect(form.getByLabelText(/^Address/)).toHaveValue('https://gateway.example.com/v1');
  });

  it('does not replace a gateway through the form of a new one, and removes one only after a confirmation', async () => {
    serve([acme]);
    const user = userEvent.setup();
    withProviders(<GatewaysPanel />);
    await user.click(await screen.findByRole('button', { name: 'Add gateway' }));
    await user.type(screen.getByLabelText(/^Name/), 'acme');
    await user.type(screen.getByLabelText(/^Address/), 'https://other.example.com/v1');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByText('A gateway is already named acme. Edit that one, or choose another name.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Edit acme' }));
    await user.click(screen.getByRole('button', { name: 'Remove gateway' }));
    expect(sent).toEqual([]);
    await user.click(await screen.findByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(sent).toEqual([{ name: 'acme', gateway: null }]));
  });

  it('shows an answer that it cannot read as an error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
    withProviders(<GatewaysPanel />);
    expect(await screen.findByRole('alert')).toHaveTextContent('The gateways could not be read');
    expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled();
  });

  it('says why a gateway has no models', async () => {
    serve([{ ...acme, models: undefined, status: { source: 'discovered', modelCount: 0, rejected: 0, error: 'acme could not be reached.' } }, { ...acme, name: 'keyless', hasKey: false }]);
    withProviders(<GatewaysPanel />);
    expect(await screen.findByText('acme could not be reached.')).toBeInTheDocument();
    expect(screen.getByText('No models')).toBeInTheDocument();
    expect(screen.getByText('No key')).toBeInTheDocument();
  });

  describe('answers that overlap', () => {
    const beta: Gateway = { ...acme, name: 'beta', baseUrl: 'https://beta.example.com/v1' };
    const at = (gateway: Gateway, baseUrl: string): Gateway => ({ ...gateway, baseUrl });
    const answer = (...gateways: Gateway[]) => Response.json({ gateways, problems: [], allowedHeaders: [] });
    /** What an ordinary read answers now. */
    let stored: Gateway[];
    /** The saves and checks that wait, in the order in which they were sent. */
    let held: Array<(response: Response) => void>;
    beforeEach(() => {
      stored = [acme, beta];
      held = [];
      vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (!url.includes('custom-gateways')) return Promise.resolve(Response.json({}));
        if (init?.method !== 'PUT' && !url.includes('check=1')) return Promise.resolve(answer(...stored));
        return new Promise<Response>((resolve) => { held.push(resolve); });
      }));
    });
    const release = async (index: number, response: Response) => {
      await act(async () => {
        held[index]!(response);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };
    const editAddress = async (user: ReturnType<typeof userEvent.setup>, name: string, address: string) => {
      await user.click(await screen.findByRole('button', { name: `Edit ${name}` }));
      await user.clear(screen.getByLabelText(/^Address/));
      await user.type(screen.getByLabelText(/^Address/), address);
    };
    const saveIt = async (user: ReturnType<typeof userEvent.setup>) => {
      const sentBefore = held.length;
      await user.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(held).toHaveLength(sentBefore + 1));
    };

    it('keeps the form of another gateway open when an earlier save ends', async () => {
      const user = userEvent.setup();
      withProviders(<GatewaysPanel />);
      await editAddress(user, 'acme', 'https://new.example.com/v1');
      await saveIt(user);
      await user.click(screen.getByRole('button', { name: 'Cancel' }));
      await editAddress(user, 'beta', 'https://typed.example.com/v1');
      await release(0, answer(at(acme, 'https://new.example.com/v1'), beta));
      expect(await screen.findByText('https://new.example.com/v1')).toBeInTheDocument();
      expect(screen.getByRole('form', { name: 'Edit beta' })).toBeInTheDocument();
      expect(screen.getByLabelText(/^Address/)).toHaveValue('https://typed.example.com/v1');
      expect(screen.getByLabelText(/^Address/)).toHaveFocus();
    });

    it('keeps a second new form open when the save of the first one ends', async () => {
      const user = userEvent.setup();
      withProviders(<GatewaysPanel />);
      await user.click(await screen.findByRole('button', { name: 'Add gateway' }));
      await user.type(screen.getByLabelText(/^Name/), 'first');
      await user.type(screen.getByLabelText(/^Address/), 'https://first.example.com/v1');
      await saveIt(user);
      await user.click(screen.getByRole('button', { name: 'Cancel' }));
      await user.click(screen.getByRole('button', { name: 'Add gateway' }));
      await user.type(screen.getByLabelText(/^Name/), 'second');
      await release(0, answer(acme, beta, { ...acme, name: 'first' }));
      expect(await screen.findByRole('button', { name: 'Edit first' })).toBeInTheDocument();
      expect(screen.getByRole('form', { name: 'New gateway' })).toBeInTheDocument();
      expect(screen.getByLabelText(/^Name/)).toHaveValue('second');
      expect(screen.getByLabelText(/^Name/)).toHaveFocus();
    });

    it('keeps a saved address when an older check ends after it', async () => {
      const user = userEvent.setup();
      withProviders(<GatewaysPanel />);
      await user.click(await screen.findByRole('button', { name: 'Check again' }));
      await editAddress(user, 'acme', 'https://new.example.com/v1');
      await saveIt(user);
      stored = [at(acme, 'https://new.example.com/v1'), beta];
      await release(1, answer(...stored));
      expect(await screen.findByText('https://new.example.com/v1')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Edit acme' })).toHaveFocus();
      await release(0, answer(acme, beta));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled());
      expect(screen.getByText('https://new.example.com/v1')).toBeInTheDocument();
      expect(screen.queryByText(acme.baseUrl)).toBeNull();
    });

    it.each([['one after the other', false], ['together', true]])('shows both changes when two saves overlap and end %s', async (_name, together) => {
      const user = userEvent.setup();
      withProviders(<GatewaysPanel />);
      await editAddress(user, 'acme', 'https://new-a.example.com/v1');
      await saveIt(user);
      await editAddress(user, 'beta', 'https://new-b.example.com/v1');
      await saveIt(user);
      stored = [at(acme, 'https://new-a.example.com/v1'), at(beta, 'https://new-b.example.com/v1')];
      const old = answer(stored[0]!, beta);
      if (together) await act(async () => { held[1]!(answer(...stored)); held[0]!(old); });
      else {
        await release(1, answer(...stored));
        await release(0, old);
      }
      expect(await screen.findByText('https://new-a.example.com/v1')).toBeInTheDocument();
      expect(await screen.findByText('https://new-b.example.com/v1')).toBeInTheDocument();
      expect(screen.queryByText(beta.baseUrl)).toBeNull();
      expect(screen.queryByRole('form')).toBeNull();
    });
  });
});
