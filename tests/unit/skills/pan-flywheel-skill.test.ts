/** PAN-6698 WI-10: the Flywheel loop reads GitHub state from Overdeck and blocks with the wait verbs; it never polls GitHub. */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { needsYouAnswerMessage } from '@overdeck/contracts';
import { describe, expect, it } from 'vitest';
import { parkedIssuesIn } from '../../../src/lib/backlog/parked-list.js';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const read = (path: string) => readFileSync(`${ROOT}${path}`, 'utf8');

describe.each(['sync-sources/skills/pan-flywheel/SKILL.md', 'roles/flywheel.md'])('%s', (path) => {
  const text = read(path);

  it('prescribes no gh status read', () => {
    for (const command of ['gh run list', 'gh run watch', 'gh pr view', 'gh pr checks', 'gh pr list']) expect(text, command).not.toContain(command);
  });

  it('names the wait verbs and the status field that replace them', () => {
    for (const name of ['pan ci wait main --commit <merge sha>', 'pan pr wait', '.github.mainCi', 'wait_ci', 'wait_pull_request', 'pan reload --green']) expect(text, name).toContain(name);
  });

  it('keeps a queued, running or cancelled main run from reading as unknown', () => {
    expect(text).toMatch(/runs are no verdict/);
  });

  it('picks work from pan backlog next (PAN-6395)', () => {
    expect(text).toContain('pan backlog next');
  });
});

describe('sync-sources/skills/pan-flywheel/SKILL.md pickup (PAN-6395)', () => {
  const text = read('sync-sources/skills/pan-flywheel/SKILL.md');

  it('applies dependencies and zones through pan backlog next and keeps the pickup gate', () => {
    expect(text).toContain('pan backlog next');
    expect(text).not.toContain('not blocked');
    expect(text).toContain('## Pickup gate');
    expect(text).toContain('ready && planned && (released || auto_pickup_backlog || activeBookMember)');
  });

  it('starts at most one backlog issue per tick and reports a failing command', () => {
    expect(text).toContain('Start at most one backlog issue per tick');
    expect(text).toContain('If the command fails, start nothing from the backlog this tick');
    expect(text).toContain('pan backlog next failing:');
  });
});

describe('sync-sources/skills/pan-flywheel/SKILL.md tick marker (PAN-7710)', () => {
  const section = read('sync-sources/skills/pan-flywheel/SKILL.md').split('## Tick marker')[1]!.split('\n## ')[0]!.replace(/\s+/g, ' ');

  it('asks a question that has choices with pan ask, before the marker', () => {
    expect(section).toContain('**`needs-you` never holds a question that has choices.** Yes or no is a choice.');
    expect(section).toContain('Ask it with `pan ask --title` (see "Ask the operator") before you print the marker');
    expect(section).toContain('"Should I start them?" in the message and `needs-you=start the two fixes (PAN-1, PAN-2)` in the marker is the mistake');
  });

  it('knows the header of an answer, and drops or rewords the item afterwards', () => {
    const [header] = needsYouAnswerMessage('x', 'y').split('\n');
    expect(section).toContain(`a message that starts \`${header}\` and names the item`);
    expect(section).toContain('Act on it, and drop the item from the next tick, or word it anew');
  });
});

describe('sync-sources/skills/pan-flywheel/SKILL.md parking (PAN-7962)', () => {
  const text = read('sync-sources/skills/pan-flywheel/SKILL.md');
  const phase = text.slice(text.indexOf('## Phase 5'), text.indexOf('## Stop conditions'));

  it('writes the label and a line that Overdeck reads', () => {
    expect(phase).toContain('--add-label parked');
    const example = /```\n([\s\S]*?)```/.exec(phase)![1]!.replace(/^ {3}/gm, '');
    expect([...parkedIssuesIn(example)]).toEqual(['PAN-123']);
  });

  it('says that either record parks an issue', () => {
    expect(text).toContain('Either record is enough');
    expect(text).not.toContain('entry alone does not');
  });
});
