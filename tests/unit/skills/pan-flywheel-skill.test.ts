/** PAN-6698 WI-10: the Flywheel loop reads GitHub state from Overdeck and blocks with the wait verbs; it never polls GitHub. */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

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
