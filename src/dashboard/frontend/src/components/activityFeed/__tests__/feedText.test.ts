import { describe, expect, it } from 'vitest';
import type { FeedEntryRow, FeedSystemRow } from '@overdeck/contracts';
import { feedSection, feedTime, linkLabel, splitMessage, systemLink, systemText, timelineTime } from '../feedText';

const now = new Date('2026-12-18T09:00:00');
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();

function system(family: FeedSystemRow['family'], ...items: Array<Partial<FeedEntryRow>>): FeedSystemRow {
  const entries = items.map((item, index): FeedEntryRow => ({
    kind: 'entry', key: `entry:${index}`, family, source: 'dashboard', level: 'info', message: 'm', details: null, at: ago(index * 10), since: ago(index * 10), needsYou: false, link: null, ...item,
  }));
  return { kind: 'system', key: 'k', family, items: entries, at: entries[0]!.at };
}

describe('feed times', () => {
  it.each([[-1, 'now'], [0.5, 'now'], [4, '4m'], [59, '59m'], [60, '8:00 AM'], [13 * 60, 'Thu 8:00 PM'], [3 * 24 * 60, 'Tue 9:00 AM'], [6.5 * 24 * 60, 'Dec 11']] as const)('%s minutes ago reads %s', (minutes, text) => {
    expect(feedTime(ago(minutes), now)).toBe(text);
  });

  it('names the moment, not the age, on a timeline line', () => {
    expect(timelineTime(ago(4), now)).toBe('8:56 AM');
    expect(timelineTime(ago(13 * 60), now)).toBe('Dec 17');
  });

  it.each([[59, 'Last hour'], [60, 'Earlier today'], [10 * 60, 'Before today']] as const)('%s minutes ago belongs to %s', (minutes, section) => {
    expect(feedSection(ago(minutes), now)).toBe(section);
  });
});

describe('feed sentences', () => {
  it('splits a message at its first sentence, not inside a version or a size', () => {
    expect(splitMessage('[harness-auto-update] Grok Build: updated 1.0.112 -> 1.0.116. New launches use 1.0.116.')).toEqual({
      title: 'Grok Build: updated 1.0.112 -> 1.0.116', rest: 'New launches use 1.0.116.',
    });
    expect(splitMessage('One sentence.')).toEqual({ title: 'One sentence', rest: '' });
  });

  it('sums up a day of restarts with its failures, and a day of tool updates', () => {
    const restart = { message: 'Dashboard restarted via pan reload (5.8s)' };
    expect(systemText(system('restart', restart, restart, { message: 'Restart failed', level: 'error' }), now)).toEqual({
      title: 'Dashboard restarted 2 times today', rest: 'Last at 9:00 AM: Dashboard restarted via pan reload (5.8s). 1 failed.',
    });
    expect(systemText(system('restart', restart, { message: 'Restart failed', level: 'error' }), now).title).toBe('Dashboard restarted once today');
    expect(systemText(system('harness-update', { message: 'Codex: updated' }, { message: 'Claude Code: updated' }), now)).toEqual({
      title: '2 agent tool updates today', rest: 'Codex: updated · Claude Code: updated',
    });
  });

  it('never tells a cost alert as a restart', () => {
    const alert = { message: 'PAN-1 passed its daily limit. Spend is $12.40.' };
    expect(systemText(system('cost', alert, alert), now)).toEqual({ title: 'PAN-1 passed its daily limit', rest: 'Spend is $12.40.' });
  });

  it('gives every system row a labelled destination', () => {
    expect(linkLabel(systemLink(system('other', { link: '/conv/4' })))).toBe('Open conversation');
    expect(linkLabel(systemLink(system('other', { link: 'https://github.com/o/r/actions/runs/77' })))).toBe('Open on GitHub');
    expect(linkLabel(systemLink(system('memory', {})))).toBe('Open Resources');
    expect(linkLabel(systemLink(system('harness-update', {})))).toBe('Open Settings');
    expect(linkLabel(systemLink(system('mcp', {})))).toBe('Open Settings');
    expect(systemLink(system('mcp', {}))).toBe('/settings/anywhere');
    expect(systemLink(system('cost', { link: '/usage?metric=cost' }))).toBe('/usage?metric=cost');
    expect(linkLabel(systemLink(system('cost', {})))).toBe('Open Usage');
    expect(linkLabel(systemLink(system('other', {})))).toBe('Open Health');
  });
});
