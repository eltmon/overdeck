/** PAN-7440: overlapping pickers share one request per model list, and a save is never hidden by an older one. */
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { forgetModelCatalogReads, gatewaysPending, installModelCatalogRefresh, modelCatalogChanged, onGatewayDiscoveryEnd, onModelCatalogChange, readAvailableModels, readHarnessPolicy, readOpenRouterModels } from '../modelCatalogRead';

describe('model catalog reads', () => {
  let answers: Array<{ url: string; resolve: (response: Response) => void; reject: (error: unknown) => void }>;
  beforeEach(() => {
    forgetModelCatalogReads();
    answers = [];
    vi.stubGlobal('fetch', vi.fn((url: string) => new Promise<Response>((resolve, reject) => { answers.push({ url, resolve, reject }); })));
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it.each([
    ['/api/settings/available-models', readAvailableModels],
    ['/api/settings/openrouter/models', readOpenRouterModels],
  ])('%s: joins a read under way and never reuses an answer', async (url, read) => {
    const both = [read(), read()];
    expect(answers.map((answer) => answer.url)).toEqual([url]);
    answers[0]!.resolve(Response.json({ n: 1 }));
    expect(await Promise.all(both)).toEqual([{ n: 1 }, { n: 1 }]);
    void read();
    expect(answers).toHaveLength(2);
  });

  it('asks the harness policy once for the same models in another order', () => {
    void readHarnessPolicy(['b', 'a', 'b']);
    void readHarnessPolicy(['a', 'b']);
    void readHarnessPolicy(['a', 'c']);
    expect(answers.map((answer) => answer.url)).toEqual(['/api/settings/harness-policy?models=a%2Cb', '/api/settings/harness-policy?models=a%2Cc']);
  });

  describe('the policy of a long list', () => {
    const ids = (count: number, length: number) => Array.from({ length: count }, (_, i) => `m${i}`.padEnd(length, 'x'));
    /** The encoded ids of each request. */
    const queries = () => answers.map((answer) => answer.url.replace('/api/settings/harness-policy?models=', ''));
    const asked = () => queries().map((query) => decodeURIComponent(query).split(','));
    const answerAll = () => asked().forEach((batch, i) => {
      answers[i]!.resolve(Response.json({ decisions: Object.fromEntries(batch.map((id) => [id, { pi: { allowed: true } }])) }));
    });

    it('asks for at most 200 ids at once, and joins the decisions', async () => {
      const models = ids(251, 5);
      const policy = readHarnessPolicy(models);
      expect(asked().map((batch) => batch.length)).toEqual([200, 51]);
      answerAll();
      expect(Object.keys((await policy).decisions).sort()).toEqual([...models].sort());
    });

    it('keeps each request within 8,000 characters', async () => {
      const models = ids(200, 189).map((id) => id.replace('m', 'm/'));
      const policy = readHarnessPolicy(models);
      for (const query of queries()) expect(query.length).toBeLessThanOrEqual(8_000);
      answerAll();
      expect(Object.keys((await policy).decisions)).toHaveLength(200);
    });

    it('shares the requests of two readers with the same ids in another order', () => {
      const models = ids(251, 5);
      void readHarnessPolicy(models);
      void readHarnessPolicy([...models].reverse());
      expect(answers).toHaveLength(2);
    });

    it('takes an answer without decisions as none, and rejects when one request fails', async () => {
      const refused = readHarnessPolicy(['a']);
      answers[0]!.resolve(Response.json({ error: 'no' }));
      expect(await refused).toEqual({ decisions: {} });
      const failed = readHarnessPolicy(ids(251, 5));
      answers[1]!.resolve(Response.json({ decisions: {} }));
      answers[2]!.reject(new TypeError('Failed to fetch'));
      await expect(failed).rejects.toThrow('Failed to fetch');
    });
  });

  it('reads again after a save, although an older read is still under way', async () => {
    const old = readAvailableModels();
    forgetModelCatalogReads();
    const saved = readAvailableModels();
    expect(answers).toHaveLength(2);
    answers[0]!.resolve(Response.json({ saved: false }));
    await old;
    // The end of the old read must not end the join of the new one.
    void readAvailableModels();
    expect(answers).toHaveLength(2);
    answers[1]!.resolve(Response.json({ saved: true }));
    await expect(saved).resolves.toEqual({ saved: true });
  });

  it('tells the listeners of a change in their order, after it has dropped the reads under way', () => {
    void readOpenRouterModels();
    const order: string[] = [];
    const stop = [
      onModelCatalogChange(() => { order.push('first'); void readOpenRouterModels(); }),
      onModelCatalogChange(() => { order.push('second'); void readOpenRouterModels(); }),
    ];
    modelCatalogChanged();
    expect(order).toEqual(['first', 'second']);
    expect(answers).toHaveLength(2); // The old one, and one for both listeners.
    stop.forEach((end) => end());
    modelCatalogChanged();
    expect(order).toHaveLength(2);
  });

  it('reads the [available-models] query again after a change', async () => {
    const client = new QueryClient();
    const stop = installModelCatalogRefresh(client);
    const queryFn = vi.fn(async () => ({}));
    const end = new QueryObserver(client, { queryKey: ['available-models'], queryFn, staleTime: 60_000 }).subscribe(() => {});
    await vi.waitFor(() => expect(client.getQueryData(['available-models'])).toEqual({}));
    forgetModelCatalogReads();
    expect(queryFn).toHaveBeenCalledTimes(1);
    modelCatalogChanged();
    await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2));
    end();
    stop();
  });

  it('drops the answer of a first [available-models] load from before the change', async () => {
    const client = new QueryClient();
    const stop = installModelCatalogRefresh(client);
    const loads: Array<(models: string) => void> = [];
    const queryFn = () => new Promise<string>((resolve) => { loads.push(resolve); });
    const end = new QueryObserver(client, { queryKey: ['available-models'], queryFn, staleTime: 60_000 }).subscribe(() => {});
    await vi.waitFor(() => expect(loads).toHaveLength(1));
    modelCatalogChanged();
    await vi.waitFor(() => expect(loads).toHaveLength(2));
    loads[1]!('new');
    await vi.waitFor(() => expect(client.getQueryData(['available-models'])).toBe('new'));
    loads[0]!('old');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(client.getQueryData(['available-models'])).toBe('new');
    end();
    stop();
  });

  describe('a list that is not complete yet', () => {
    const LIST = '/api/settings/available-models';
    const custom = (...ids: string[]) => ({ custom: ids.map((id) => ({ id })) });
    const pending = (body: unknown) => Response.json(body, { headers: { 'x-overdeck-gateways-pending': '1' } });
    let events: string[];
    let stop: Array<() => void>;
    beforeEach(() => {
      events = [];
      stop = [
        onGatewayDiscoveryEnd((ids) => { events.push(`end ${ids.join()} ${gatewaysPending()}`); }),
        onModelCatalogChange(() => { events.push('changed'); }),
      ];
    });
    afterEach(() => { stop.forEach((end) => end()); });

    it('starts one wait for all readers, and tells of other rows once', async () => {
      const both = [readAvailableModels(), readAvailableModels()];
      answers[0]!.resolve(pending(custom('custom:a/old')));
      await Promise.all(both);
      expect(gatewaysPending()).toBe(true);
      // A settings autosave drops the reads, but not the wait, and the next incomplete list starts no second one.
      forgetModelCatalogReads();
      const next = readAvailableModels();
      answers[2]!.resolve(pending(custom('custom:a/old')));
      await next;
      expect(answers.map((answer) => answer.url)).toEqual([LIST, `${LIST}?wait=gateways`, LIST]);
      answers[1]!.resolve(Response.json(custom('custom:a/old', 'custom:a/new')));
      await vi.waitFor(() => expect(events).toEqual(['end custom:a/old,custom:a/new false', 'changed']));
      expect(gatewaysPending()).toBe(false);
    });

    it('tells of no change when the rows are the same, and of none after a failed wait', async () => {
      const same = readAvailableModels();
      answers[0]!.resolve(pending(custom('custom:a/m')));
      await same;
      answers[1]!.resolve(Response.json(custom('custom:a/m')));
      await vi.waitFor(() => expect(events).toEqual(['end custom:a/m false']));

      const failed = readAvailableModels();
      answers[2]!.resolve(pending(custom('custom:a/m')));
      await failed;
      answers[3]!.resolve(new Response('no', { status: 500 }));
      await vi.waitFor(() => expect(events).toEqual(['end custom:a/m false', 'end  false']));
    });

    it('starts no wait for a complete list, and rejects an answer that is not OK', async () => {
      const complete = readAvailableModels();
      answers[0]!.resolve(Response.json(custom()));
      await complete;
      expect(gatewaysPending()).toBe(false);
      const refused = readAvailableModels();
      answers[1]!.resolve(Response.json({ error: 'no' }, { status: 500 }));
      await expect(refused).rejects.toThrow('Failed to load the available models');
      expect(answers).toHaveLength(2);
    });
  });

  it('rejects for everyone who joined, and reads again after it', async () => {
    const both = [readAvailableModels(), readAvailableModels()];
    answers[0]!.reject(new TypeError('Failed to fetch'));
    for (const read of both) await expect(read).rejects.toThrow('Failed to fetch');
    void readAvailableModels();
    expect(answers).toHaveLength(2);
  });
});
