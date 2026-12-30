import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { editProjectsYaml } from '../../../../src/lib/projects/registry-text.js';

const FIXTURE = `# Registry of this computer
# second line

settings: 1 # top note

# All projects
projects: # the list
  # heading of alpha
  alpha:
    name: Alpha  # short name
    path: /p/alpha
    # why these repos
    workspace:
      type: polyrepo
      repos:
      - name: api
        path: api
        # deeper note of alpha
  # heading of beta
  beta:
    name: "Beta"
    # inside beta
    path: /p/beta

  # disabled: gamma

# end of the file
`;

type Registry = { settings?: number; projects: Record<string, Record<string, unknown>> };

function edit(content: string, change: (config: Registry) => void) {
  const next = parse(content) as Registry;
  change(next);
  const edited = editProjectsYaml(content, next);
  expect(parse(edited.content)).toEqual(JSON.parse(JSON.stringify(next)));
  return edited;
}

function expectText(content: string, change: (config: Registry) => void, expected: string) {
  expect(edit(content, change)).toEqual({ content: expected, keptLayout: true });
}

describe('editProjectsYaml', () => {
  it('returns the same text when no value changes', () => {
    expectText(FIXTURE, config => { config.projects.alpha.budget = undefined; }, FIXTURE);
  });

  it('adds a project after the indented comments of the list', () => {
    expectText(FIXTURE, config => { config.projects.delta = { name: 'Delta', path: '/p/delta' }; },
      FIXTURE.replace('  # disabled: gamma\n', '  # disabled: gamma\n\n  delta:\n    name: Delta\n    path: /p/delta\n'));
  });

  it('replaces only the value of a scalar and keeps its note', () => {
    expectText(FIXTURE, config => { config.projects.alpha.name = 'First: one'; },
      FIXTURE.replace('name: Alpha  # short name', 'name: "First: one"  # short name'));
  });

  it('adds a field after the last content line of its project', () => {
    expectText(FIXTURE, config => { config.projects.beta.issue_prefix = 'BETA'; },
      FIXTURE.replace('path: /p/beta\n', 'path: /p/beta\n    issue_prefix: BETA\n'));
  });

  it('writes a changed list again and leaves the lines around it', () => {
    expectText(FIXTURE, config => {
      (config.projects.alpha.workspace as Record<string, unknown>).repos = [{ name: 'web', path: 'web' }];
    }, FIXTURE.replace(
      '      repos:\n      - name: api\n        path: api\n',
      '      repos:\n        - name: web\n          path: web\n',
    ));
  });

  it('removes a field and leaves the comment above it', () => {
    expectText(FIXTURE, config => { delete config.projects.beta.path; }, FIXTURE.replace('    path: /p/beta\n', ''));
  });

  it('removes a project with its deeper comments and keeps the comment above the next one', () => {
    const start = FIXTURE.indexOf('  alpha:\n');
    const end = FIXTURE.indexOf('  # heading of beta\n');
    expectText(FIXTURE, config => { delete config.projects.alpha; }, FIXTURE.slice(0, start) + FIXTURE.slice(end));
  });

  it('keeps the comments of the list when the last project goes, and when one comes back', () => {
    const empty = `# top
projects: {} # the list
  # heading
  # more
# end
`;
    expectText(`# top
projects: # the list
  # heading
  a:
    name: A
  # more
# end
`, config => { delete config.projects.a; }, empty);
    expectText(empty, config => { config.projects.b = { name: 'B' }; },
      empty.replace('projects: {} # the list\n', 'projects: # the list\n  b:\n    name: B\n'));
  });

  it('fills an empty projects key above its indented comments', () => {
    const content = 'projects:\n  # a:\n  #   name: A\n';
    const next = { projects: { b: { name: 'B' } } };
    expect(editProjectsYaml(content, next)).toEqual({
      content: 'projects:\n  b:\n    name: B\n  # a:\n  #   name: A\n',
      keptLayout: true,
    });
  });

  it('uses the indentation of the file', () => {
    const content = 'projects:\n    a:\n        name: A # note\n        path: /a\n';
    expectText(content, config => {
      config.projects.a.path = '/b';
      config.projects.a.tracker = 'jira';
      config.projects.c = { name: 'C' };
    }, 'projects:\n    a:\n        name: A # note\n        path: /b\n        tracker: jira\n    c:\n      name: C\n');
  });

  it('does not take a line of a block scalar for a comment', () => {
    const content = 'projects:\n  a:\n    name: A\n    prompt: |\n      first\n      # not a comment\n  # about b\n  b:\n    name: B\n';
    expectText(content, config => { config.projects.a.tracker = 'jira'; },
      content.replace('# not a comment\n', '# not a comment\n    tracker: jira\n'));
    expectText(content, config => { config.projects.a.prompt = 'short'; },
      content.replace('|\n      first\n      # not a comment\n', 'short\n'));
    expectText(content, config => { delete config.projects.a; }, 'projects:\n  # about b\n  b:\n    name: B\n');
  });

  it('adds to a file without a line break at its end', () => {
    expectText('projects:\n  a:\n    name: A', config => { config.projects.b = { name: 'B' }; },
      'projects:\n  a:\n    name: A\n  b:\n    name: B\n');
  });

  it('keeps an anchor in a part that does not change', () => {
    const content = 'projects:\n  a: # note\n    env: &env\n      load: true\n  b:\n    env: *env\n    name: B\n';
    expectText(content, config => { config.projects.b.name = 'C'; }, content.replace('name: B', 'name: C'));
  });

  it('writes the file from its values when an edit removes an anchor in use', () => {
    const content = '# top\nprojects:\n  a:\n    env: &env\n      load: true\n  b:\n    env: *env\n';
    const edited = edit(content, config => { delete config.projects.a; });
    expect(edited).toEqual({ content: 'projects:\n  b:\n    env:\n      load: true\n', keptLayout: false });
  });
});
