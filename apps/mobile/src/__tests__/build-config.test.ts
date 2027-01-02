import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import viteConfig from '../../vite.config';

const viewportOf = (htmlFile: string) => {
  const html = readFileSync(new URL(htmlFile, import.meta.url), 'utf8');
  return /<meta name="viewport" content="([^"]*)"/.exec(html)![1]!.split(',').map((part) => part.trim());
};

describe('phone app build config', () => {
  it('never lets a tap into a field leave the app zoomed', () => {
    expect(viewportOf('../../index.html')).toContain('maximum-scale=1');
  });

  it('leaves the zoom of the web page to the reader', () => {
    const web = viewportOf('../../../../src/dashboard/frontend/index.html').join(', ');
    expect(web).not.toContain('maximum-scale');
    expect(web).not.toContain('user-scalable');
  });

  it('dedupes React and React Query so frontend source shares one copy', () => {
    expect(viteConfig.resolve?.dedupe).toEqual(
      expect.arrayContaining(['react', 'react-dom', '@tanstack/react-query']),
    );
  });

  it('aliases contracts, timelapse, events and sodium-native to files that exist', () => {
    const aliases = viteConfig.resolve?.alias as Array<{ find: RegExp; replacement: string }>;
    expect(aliases.map((alias) => alias.find.source)).toEqual([
      '^@overdeck\\/contracts$',
      '^@overdeck\\/timelapse$',
      '^events$',
      '^sodium-native$',
    ]);
    for (const alias of aliases) expect(existsSync(alias.replacement), alias.replacement).toBe(true);
  });
});
