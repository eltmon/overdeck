import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RECORDING_STOP_TIMEOUT_MS, endRecording, record } from '../agent-recording.js';
import { recordingOf, recordingPointer } from '../agent-recording-state.js';
import { OBSERVE_NOW, agentCaller, observeHarness } from './agent-observe-fakes.js';

// PAN-6043 WI-15 (D-14): browser_record runs t3code's encoder in a helper page and writes the video.

let home: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'pan-6043-rec-'));
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(home, { recursive: true, force: true });
});

/** The encoder page: answers the recorder calls the module makes. */
function fakeEncoder(options: { chunks?: string[]; stopHangs?: boolean } = {}) {
  const chunks = options.chunks ?? [Buffer.from('webm-').toString('base64'), Buffer.from('bytes').toString('base64')];
  const scripts: string[] = [];
  const cursors: unknown[] = [];
  const evaluate = vi.fn(async (script: unknown, arg?: unknown) => {
    if (typeof script === 'string') {
      scripts.push(script);
      return undefined;
    }
    const source = String(script);
    if (source.includes('.frame(')) return true;
    if (source.includes('.cursor(')) return void cursors.push(arg);
    if (source.includes('.stop()')) {
      if (options.stopHangs) return new Promise(() => undefined);
      const bytes = chunks.reduce((sum, chunk) => sum + Buffer.from(chunk, 'base64').byteLength, 0);
      return { mimeType: 'video/webm;codecs=vp9', count: chunks.length, bytes, truncated: false };
    }
    if (source.includes('.chunk(')) return chunks[arg as number];
    return undefined;
  });
  return { evaluate, close: vi.fn(async () => undefined), scripts, cursors };
}

function harness(encoder = fakeEncoder()) {
  const session = Object.assign(new EventEmitter(), {
    send: vi.fn(async () => ({})),
    detach: vi.fn(async () => undefined),
  });
  const context = { newPage: vi.fn(async () => encoder), newCDPSession: vi.fn(async () => session) };
  const cdp = {
    send: vi.fn(async (method: string) => (method === 'Page.captureScreenshot' ? { data: Buffer.from('jpeg').toString('base64') } : { result: {} })),
  };
  const h = observeHarness({
    overdeckHome: home,
    page: { context: () => context, viewportSize: () => ({ width: 1280, height: 800 }) },
    tab: { cdp, dialog: null, closing: false },
  });
  return { ...h, encoder, session, context };
}

describe('record', () => {
  it('starts: the helper page runs the encoder script and the own session starts a quality 90 screencast', async () => {
    const h = harness();
    await expect(record(h.rt, agentCaller(), { action: 'start' })).resolves.toEqual({ action: 'start', startedAt: new Date(OBSERVE_NOW).toISOString() });
    expect(h.context.newPage).toHaveBeenCalledTimes(1);
    expect(h.encoder.scripts[0]).toContain('window.__overdeckRecorder');
    expect(h.encoder.scripts[0]).toContain('captureStream(30)');
    expect(h.session.send).toHaveBeenCalledWith('Page.startScreencast', { format: 'jpeg', quality: 90, everyNthFrame: 1 });
    expect(recordingOf(h.tab)).toEqual({ startedAt: new Date(OBSERVE_NOW).toISOString() });
    expect(h.tab.control.agentId).toBe('agent-pan-1');
  });

  it('refuses a second start and a stop with nothing running', async () => {
    const h = harness();
    await expect(record(h.rt, agentCaller(), { action: 'stop' })).rejects.toMatchObject({ code: 'browser_recording_not_active' });
    await record(h.rt, agentCaller(), { action: 'start' });
    await expect(record(h.rt, agentCaller(), { action: 'start' })).rejects.toMatchObject({ code: 'browser_recording_active' });
    expect(h.context.newPage).toHaveBeenCalledTimes(1);
  });

  it('stops: joins the chunks into <tabId>-<now>.webm and closes the helper page', async () => {
    const h = harness();
    await record(h.rt, agentCaller(), { action: 'start' });
    const answer = await record(h.rt, agentCaller(), { action: 'stop' });
    const expected = path.join(home, 'tmp', 'browser-captures', 'agent-pan-1', `tab-1-${OBSERVE_NOW}.webm`);
    expect(answer).toEqual({ action: 'stop', startedAt: new Date(OBSERVE_NOW).toISOString(), path: expected, mimeType: 'video/webm', sizeBytes: 10, truncated: false });
    expect(await readFile(expected, 'utf8')).toBe('webm-bytes');
    expect(h.encoder.close).toHaveBeenCalled();
    expect(h.session.detach).toHaveBeenCalled();
    expect(recordingOf(h.tab)).toBeNull();
  });

  it('discards a stop slower than 50 s with browser_timeout', async () => {
    const h = harness(fakeEncoder({ stopHangs: true }));
    await record(h.rt, agentCaller(), { action: 'start' });
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const stopping = expect(record(h.rt, agentCaller(), { action: 'stop' })).rejects.toMatchObject({ code: 'browser_timeout' });
    await vi.advanceTimersByTimeAsync(RECORDING_STOP_TIMEOUT_MS);
    await stopping;
    expect(h.encoder.close).toHaveBeenCalled();
    expect(recordingOf(h.tab)).toBeNull();
    expect(await readdir(path.join(home, 'tmp', 'browser-captures', 'agent-pan-1')).catch(() => [])).toEqual([]);
  });

  it('discards the recording when the recorded page closes', async () => {
    const h = harness();
    await record(h.rt, agentCaller(), { action: 'start' });
    h.page.emit('close');
    await vi.waitFor(() => expect(h.encoder.close).toHaveBeenCalled());
    expect(recordingOf(h.tab)).toBeNull();
    expect(h.session.detach).toHaveBeenCalled();
  });

  it('forwards the agent pointer to the encoder, and endRecording discards without a file', async () => {
    const h = harness();
    await record(h.rt, agentCaller(), { action: 'start' });
    recordingPointer(h.tab, 'click', 10, 20);
    await vi.waitFor(() => expect(h.encoder.cursors).toEqual([[10, 20, true]]));
    await endRecording(h.tab);
    expect(recordingOf(h.tab)).toBeNull();
    expect(h.encoder.close).toHaveBeenCalled();
    await expect(readdir(path.join(home, 'tmp'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
