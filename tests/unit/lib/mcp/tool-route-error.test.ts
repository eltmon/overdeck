/**
 * PAN-7119 FR-7: an MCP tool shows the typed files-changed error a dashboard
 * answers after its files were replaced, so the agent sees the cause and the
 * fix instead of "HTTP 500: request failed".
 */

import { describe, expect, it } from 'vitest';

import { dashboardFilesChangedMessage } from '../../../../src/lib/deploy/deployment-coherence.js';
import { routeErrorResult } from '../../../../src/lib/mcp/tool.js';

describe('routeErrorResult and the files-changed error', () => {
  it('returns an MCP error that names the cause and pan restart', () => {
    const result = routeErrorResult({
      status: 500,
      json: { error: dashboardFilesChangedMessage({}), code: 'dashboard-files-changed', detail: null },
    });

    expect(result.isError).toBe(true);
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain('HTTP 500:');
    expect(text).toContain("The dashboard's files were replaced on disk after it started");
    expect(text).toContain('pan restart');
  });
});
