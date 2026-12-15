import { describe, expect, it } from 'vitest';

import { withHomebrewDirs } from '../homebrew-path.js';

describe('withHomebrewDirs (PAN-6557)', () => {
  it('appends both Homebrew directories on macOS', () => {
    expect(withHomebrewDirs('/usr/bin:/bin', 'darwin')).toBe('/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin');
  });

  it('keeps a directory that is already there in place and adds no duplicate', () => {
    expect(withHomebrewDirs('/opt/homebrew/bin:/usr/bin', 'darwin')).toBe('/opt/homebrew/bin:/usr/bin:/usr/local/bin');
    expect(withHomebrewDirs('/usr/local/bin:/usr/bin:/opt/homebrew/bin', 'darwin')).toBe(
      '/usr/local/bin:/usr/bin:/opt/homebrew/bin',
    );
  });

  it('handles an empty PATH without an empty entry', () => {
    expect(withHomebrewDirs('', 'darwin')).toBe('/opt/homebrew/bin:/usr/local/bin');
  });

  it('returns the PATH unchanged on Linux', () => {
    expect(withHomebrewDirs('/usr/bin:/bin', 'linux')).toBe('/usr/bin:/bin');
  });
});
