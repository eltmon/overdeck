import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

// The IIFE bundle is a build output: the root build and pretest scripts run
// npm run build:timelapse first. This test never builds, so parallel runs
// cannot race on dist/.
const bundlePath = fileURLToPath(new URL('../../dist/timelapse.global.js', import.meta.url));

describe('timelapse.global.js', () => {
  it('defines OverdeckTimelapse with the codec and validator', () => {
    if (!existsSync(bundlePath)) throw new Error(`${bundlePath} is missing. Run npm run build:timelapse first.`);
    const context: { OverdeckTimelapse?: Record<string, unknown> } = {};
    runInNewContext(readFileSync(bundlePath, 'utf8'), context);
    const api = context.OverdeckTimelapse;
    expect(api).toBeDefined();
    expect(typeof api?.pack).toBe('function');
    expect(typeof api?.unpack).toBe('function');
    expect(typeof api?.validateTimelapseData).toBe('function');
  });
});
