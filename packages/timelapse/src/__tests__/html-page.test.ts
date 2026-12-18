import { describe, expect, it } from 'vitest';
import { pack, type PackedTimelapseData } from '../core/packed.js';
import type { TimelapseData } from '../core/schema.js';
import { renderStandalonePage } from '../node/html-page.js';

const data: TimelapseData = {
  schemaVersion: 1,
  events: [{ t: 100, path: 'a/</script><script>alert(1)</script>.ts', action: 'A', author: 'Ada' }],
  milestones: [{ t: 100, label: 'Breaks </script> out \u2028 and \u2029 <!-- here' }],
};

function dataBlock(html: string): string {
  const match = /<script type="application\/json" id="timelapse-data">([\s\S]*?)<\/script>/.exec(html);
  if (!match) throw new Error('no data block');
  return match[1];
}

describe('renderStandalonePage', () => {
  it('keeps a </script> label inside the JSON block and parses back to the same data', () => {
    const html = renderStandalonePage({ data: pack(data), playerJs: 'window.OverdeckTimelapse = {};', title: 'T' });
    const parsed = JSON.parse(dataBlock(html)) as PackedTimelapseData;
    expect(parsed.milestones?.[0].label).toBe(data.milestones?.[0].label);
    expect(parsed.paths[0]).toBe(data.events[0].path);
    expect(dataBlock(html)).not.toContain('<');
  });

  it('escapes </script inside the player source and the title', () => {
    const html = renderStandalonePage({ data, playerJs: 'var s = "</script>"; var t = "</SCRIPT";', title: '<b>&"x"</b>' });
    expect(html).toContain('var s = "<\\/script>"; var t = "<\\/SCRIPT";');
    expect(html).toContain('<title>&lt;b&gt;&amp;&quot;x&quot;&lt;/b&gt;</title>');
    // Exactly three script elements close: data, player, bootstrap.
    expect(html.match(/<\/script>/g)).toHaveLength(3);
  });

  it('makes no network request: no script src, no link, no http URLs', () => {
    const html = renderStandalonePage({ data: pack(data), playerJs: 'window.OverdeckTimelapse = {};' });
    expect(html).not.toContain('<script src=');
    expect(html).not.toContain('<link');
    expect(html).not.toContain('http://');
    expect(html).not.toContain('https://');
    expect(html).toContain("OverdeckTimelapse.mount(document.getElementById('app')");
  });
});
