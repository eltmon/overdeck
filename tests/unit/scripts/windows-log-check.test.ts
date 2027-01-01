import { describe, expect, it } from 'vitest';

import { procLines } from '../../../scripts/windows/log-check.mjs';

describe('procLines (PAN-8335)', () => {
  // The two forms of the fault in run 52990347252 of windows-conversation.
  const REAL = "[server] [hygiene-scheduler] patrolMemoryPressure failed: Error: ENOENT: no such file or directory, open 'C:\\proc\\meminfo'";
  const ESCAPED = "  path: 'C:\\\\proc\\\\meminfo'";
  const LINUX = "ENOENT: no such file or directory, open '/proc/stat'";

  it('returns the lines that name a path below /proc, with either separator', () => {
    expect(procLines([REAL, 'a quiet line', ESCAPED, LINUX].join('\r\n'))).toEqual([REAL, ESCAPED, LINUX]);
  });

  it('leaves out a file whose name only starts with proc', () => {
    expect(procLines('    at file:///C:/app/dist/dashboard/server/proc-memory-98284d06.js:12:3')).toEqual([]);
  });
});
