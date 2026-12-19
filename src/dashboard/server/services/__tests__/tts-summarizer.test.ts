import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ subscriber: null as ((event: unknown) => void) | null }));
vi.mock('../../../../lib/config-yaml.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/config-yaml.js')>()),
  loadConfigSync: () => ({
    config: { ttsSummarizer: { enabled: true, model: 'gpt-5.4-mini', batchWindowSeconds: 10 }, apiKeys: { openai: 'test-key' } },
  }),
}));
vi.mock('../../../../lib/background-ai/features.js', () => ({ isBackgroundFeatureEnabled: () => true }));
vi.mock('../../../../lib/background-ai/cost.js', () => ({ recordBackgroundAiCost: vi.fn() }));
vi.mock('../../event-store.js', () => ({
  initEventStore: async () => ({
    subscribe: (fn: (event: unknown) => void) => {
      mocks.subscriber = fn;
      return () => { mocks.subscriber = null; };
    },
  }),
}));

import { buildSummarizerRequestBody, startTtsSummarizer, stopTtsSummarizer, type ActivityItem } from '../tts-summarizer.js';

const items: ActivityItem[] = [
  { source: 'test', level: 'info', message: 'PAN-4327 tests passed', timestamp: new Date().toISOString() },
  { source: 'test', level: 'info', message: 'PAN-4327 pushed', timestamp: new Date().toISOString() },
];

describe('buildSummarizerRequestBody (PAN-4327)', () => {
  it('sends temperature for a model that accepts sampling params', () => {
    const body = buildSummarizerRequestBody('gpt-5.4-mini', items);
    expect(body.temperature).toBe(0.4);
    expect(body.max_tokens).toBe(80);
    expect(body.messages).toHaveLength(2);
  });

  it('omits temperature for a sampling-restricted model', () => {
    const body = buildSummarizerRequestBody('claude-sonnet-5-5', items);
    expect(body).not.toHaveProperty('temperature');
    expect(body.max_tokens).toBe(80);
    expect(body.messages).toHaveLength(2);
  });
});

describe('what the summarizer hears (PAN-6732)', () => {
  afterEach(() => {
    stopTtsSummarizer();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('diagnostic rows are not buffered', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (_url: string, _init: { body: string }) => new Response('{"choices":[{"message":{"content":"<silence>"}}]}'));
    vi.stubGlobal('fetch', fetchMock);
    await startTtsSummarizer();
    const entry = (message: string, audience?: string) => mocks.subscriber!({
      type: 'activity.entry', timestamp: new Date().toISOString(), payload: { source: 'dashboard', level: 'info', message, audience },
    });

    entry('start-agent.phase=spawn', 'diagnostic');
    entry('stored before the field existed');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).not.toHaveBeenCalled();

    entry('start-agent.phase=spawn', 'diagnostic');
    entry('PAN-1 merged', 'feed');
    entry('PAN-1 removed its stack', 'timeline');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchMock.mock.calls[0]![1].body) as { messages: Array<{ content: string }> };
    expect(body.messages[1]!.content).toBe('Recent activity:\n- PAN-1 merged\n- PAN-1 removed its stack');
  });
});
