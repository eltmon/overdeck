/**
 * PAN-6484: runChunkedConversationScan discovers once, then scans the
 * discovered files in SCAN_CONVERSATIONS_CHUNK_SIZE-sized jobs on the long
 * worker lane, so a large boot rescan yields the lane between chunks.
 */
import { describe, expect, it, vi } from 'vitest';

import type { DiscoveredFile } from '../../../../lib/conversations/harness-discovery.js';
import type { ScanProgress, ScanResult } from '../../../../lib/conversations/scanner.js';

const mocks = vi.hoisted(() => ({
  runDashboardDbJob: vi.fn(),
}));

vi.mock('../dashboard-db-task.js', () => ({ runDashboardDbJob: mocks.runDashboardDbJob }));

import { runChunkedConversationScan } from '../conversation-scan-chunks.js';

type Payload = { prediscoveredFiles?: DiscoveredFile[] };
type Progress = (progress: unknown) => void | Promise<void>;

function makeFiles(count: number): DiscoveredFile[] {
  return Array.from({ length: count }, (_, i) => ({
    jsonlPath: `/fake/agents/agent-${i}/session.jsonl`,
    projectDir: `/fake/agents/agent-${i}`,
    harness: 'claude-code' as const,
  }));
}

const EMPTY_RESULT: ScanResult = { inserted: 0, updated: 0, skipped: 0, errors: 0, durationMs: 0, warnings: [] };

describe('runChunkedConversationScan (PAN-6484)', () => {
  it('a 2,500-file scan runs one discovery job and three scan jobs of 1,000, 1,000 and 500 files', async () => {
    const files = makeFiles(2500);
    mocks.runDashboardDbJob.mockReset();
    mocks.runDashboardDbJob.mockImplementation(async (op: string) => (
      op === 'discoverConversationFiles' ? { files, warnings: [] } : EMPTY_RESULT
    ));

    await runChunkedConversationScan({ mode: 'system' });

    const calls = mocks.runDashboardDbJob.mock.calls;
    expect(calls[0]![0]).toBe('discoverConversationFiles');
    const scanCalls = calls.filter(([op]) => op === 'scanConversations');
    expect(scanCalls).toHaveLength(3);
    expect(scanCalls.map(([, payload]) => (payload as Payload).prediscoveredFiles?.length)).toEqual([1000, 1000, 500]);
  });

  it('sums the chunk results and keeps every warning', async () => {
    const files = makeFiles(1500);
    mocks.runDashboardDbJob.mockReset();
    let scanCall = 0;
    mocks.runDashboardDbJob.mockImplementation(async (op: string): Promise<unknown> => {
      if (op === 'discoverConversationFiles') return { files, warnings: ['discovery warning'] };
      scanCall++;
      return scanCall === 1
        ? { inserted: 3, updated: 1, skipped: 2, errors: 0, durationMs: 0, warnings: ['chunk1 warning'] }
        : { inserted: 1, updated: 0, skipped: 0, errors: 1, durationMs: 0, warnings: ['chunk2 warning'] };
    });

    const result = await runChunkedConversationScan({ mode: 'system' });

    expect(result).toMatchObject({ inserted: 4, updated: 1, skipped: 2, errors: 1 });
    expect(result.warnings).toEqual(['discovery warning', 'chunk1 warning', 'chunk2 warning']);
  });

  it('reports progress against the whole scan', async () => {
    const files = makeFiles(2500);
    mocks.runDashboardDbJob.mockReset();
    let scanCall = 0;
    mocks.runDashboardDbJob.mockImplementation(async (op: string, _payload: unknown, onProgress?: Progress): Promise<unknown> => {
      if (op === 'discoverConversationFiles') return { files, warnings: [] };
      scanCall++;
      if (scanCall === 1) {
        await onProgress?.({ dirsProcessed: 1000, dirsTotal: 1000, sessionsFound: 0, elapsedMs: 0 });
      } else if (scanCall === 2) {
        await onProgress?.({ dirsProcessed: 10, dirsTotal: 1000, sessionsFound: 0, elapsedMs: 0 });
      }
      return EMPTY_RESULT;
    });
    const reports: ScanProgress[] = [];

    await runChunkedConversationScan({ mode: 'system' }, { onProgress: (p) => { reports.push(p); } });

    expect(reports).toContainEqual(expect.objectContaining({ dirsProcessed: 1010, dirsTotal: 2500 }));
  });

  it('shouldStop halts between chunks', async () => {
    const files = makeFiles(2500);
    mocks.runDashboardDbJob.mockReset();
    mocks.runDashboardDbJob.mockImplementation(async (op: string) => (
      op === 'discoverConversationFiles' ? { files, warnings: [] } : EMPTY_RESULT
    ));
    let checks = 0;
    const shouldStop = () => { checks++; return checks > 1; };

    await runChunkedConversationScan({ mode: 'system' }, { shouldStop });

    const scanCalls = mocks.runDashboardDbJob.mock.calls.filter(([op]) => op === 'scanConversations');
    expect(scanCalls).toHaveLength(1);
  });

  it('a file the scanner cannot stat is not counted as processed', async () => {
    const files = makeFiles(2000);
    mocks.runDashboardDbJob.mockReset();
    let scanCall = 0;
    mocks.runDashboardDbJob.mockImplementation(async (op: string, _payload: unknown, onProgress?: Progress): Promise<unknown> => {
      if (op === 'discoverConversationFiles') return { files, warnings: [] };
      scanCall++;
      if (scanCall === 1) {
        await onProgress?.({ dirsProcessed: 999, dirsTotal: 1000, sessionsFound: 0, elapsedMs: 0 });
        return { ...EMPTY_RESULT, errors: 1 };
      }
      await onProgress?.({ dirsProcessed: 1, dirsTotal: 1000, sessionsFound: 0, elapsedMs: 0 });
      return EMPTY_RESULT;
    });
    const reports: ScanProgress[] = [];

    await runChunkedConversationScan({ mode: 'system' }, { onProgress: (p) => { reports.push(p); } });

    expect(reports.at(-1)).toMatchObject({ dirsProcessed: 1000 });
  });

  it('an empty discovery runs no scan job', async () => {
    mocks.runDashboardDbJob.mockReset();
    mocks.runDashboardDbJob.mockImplementation(async (op: string): Promise<unknown> => {
      if (op === 'discoverConversationFiles') return { files: [], warnings: [] };
      throw new Error('scanConversations should not be dispatched for an empty discovery');
    });

    const result = await runChunkedConversationScan({ mode: 'system' });

    const scanCalls = mocks.runDashboardDbJob.mock.calls.filter(([op]) => op === 'scanConversations');
    expect(scanCalls).toHaveLength(0);
    expect(result).toMatchObject({ inserted: 0, updated: 0, skipped: 0, errors: 0 });
  });
});
