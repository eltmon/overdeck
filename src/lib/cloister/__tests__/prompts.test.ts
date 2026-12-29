import { describe, it, expect, beforeEach, afterEach } from '@effect/vitest';
import { Effect } from 'effect';
import { mkdirSync, writeFileSync, rmSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { renderPrompt, PromptError } from '../prompts.js';

const __filename = fileURLToPath(import.meta.url);
const PROMPTS_DIR = join(dirname(__filename), '..', 'prompts');

const SCRATCH = '__test-scratch__';
const SCRATCH_PATH = join(PROMPTS_DIR, `${SCRATCH}.md`);

function writeScratch(body: string): void {
  mkdirSync(PROMPTS_DIR, { recursive: true });
  writeFileSync(SCRATCH_PATH, body, 'utf-8');
}

afterEach(() => {
  try {
    rmSync(SCRATCH_PATH, { force: true });
  } catch {
    // ignore
  }
});

describe('prompts loader', () => {
  describe('frontmatter parsing', () => {
    it.effect('parses valid frontmatter', () =>
      Effect.gen(function* () {
        writeScratch(
          `---
name: scratch
description: A scratch template for tests
requires:
  - ISSUE_ID
optional:
  - LOCAL
  - REMOTE
---
Issue: {{ISSUE_ID}}`
        );
        // The frontmatter is observable through renderPrompt: `requires` makes ISSUE_ID
        // mandatory, and `requires` + `optional` are the only variables it accepts.
        const out = yield* renderPrompt({ name: SCRATCH, vars: { ISSUE_ID: 'PAN-1', LOCAL: 'l', REMOTE: 'r' } });
        expect(out).toBe('Issue: PAN-1');
        const missing = yield* Effect.flip(renderPrompt({ name: SCRATCH, vars: { LOCAL: 'l' } }));
        expect(missing.message).toMatch(/requires variables that are missing: ISSUE_ID/);
        const unknown = yield* Effect.flip(renderPrompt({ name: SCRATCH, vars: { ISSUE_ID: 'PAN-1', OTHER: 'x' } }));
        expect(unknown.message).toMatch(/unknown variables: OTHER/);
      })
    );

    it.effect('defaults requires/optional to empty arrays when omitted', () =>
      Effect.gen(function* () {
        writeScratch(
          `---
name: scratch
description: minimal
---
hello`
        );
        // No requires/optional: renders with no variables and accepts none.
        expect(yield* renderPrompt({ name: SCRATCH, vars: {} })).toBe('hello');
        const unknown = yield* Effect.flip(renderPrompt({ name: SCRATCH, vars: { ANY: 'x' } }));
        expect(unknown.message).toMatch(/unknown variables: ANY/);
      })
    );

    it.effect('fails when frontmatter is missing entirely', () =>
      Effect.gen(function* () {
        writeScratch('hello world');
        const err = yield* Effect.flip(renderPrompt({ name: SCRATCH, vars: {} }));
        expect(err).toBeInstanceOf(PromptError);
        expect(err.message).toMatch(/missing YAML frontmatter/);
      })
    );

    it.effect('fails when name field is missing', () =>
      Effect.gen(function* () {
        writeScratch(
          `---
description: no name
---
body`
        );
        const err = yield* Effect.flip(renderPrompt({ name: SCRATCH, vars: {} }));
        expect(err.message).toMatch(/missing required field "name"/);
      })
    );

    it.effect('fails when description field is missing', () =>
      Effect.gen(function* () {
        writeScratch(
          `---
name: scratch
---
body`
        );
        const err = yield* Effect.flip(renderPrompt({ name: SCRATCH, vars: {} }));
        expect(err.message).toMatch(/missing required field "description"/);
      })
    );

    it.effect('fails when requires is not a string array', () =>
      Effect.gen(function* () {
        writeScratch(
          `---
name: scratch
description: bad requires
requires:
  foo: bar
---
body`
        );
        const err = yield* Effect.flip(renderPrompt({ name: SCRATCH, vars: {} }));
        expect(err.message).toMatch(/"requires" must be a list of strings/);
      })
    );

    it.effect('fails when YAML is malformed', () =>
      Effect.gen(function* () {
        writeScratch(
          `---
name: scratch
description: bad
optional: [unclosed
---
body`
        );
        const err = yield* Effect.flip(renderPrompt({ name: SCRATCH, vars: {} }));
        expect(err.message).toMatch(/invalid YAML frontmatter/);
      })
    );

    it.effect('fails when template file is missing', () =>
      Effect.gen(function* () {
        const err = yield* Effect.flip(renderPrompt({ name: 'definitely-not-a-real-template', vars: {} }));
        expect(err.message).toMatch(/Failed to load prompt template/);
      })
    );
  });

  describe('rendering', () => {
    it.effect('substitutes a required variable', () =>
      Effect.gen(function* () {
        writeScratch(
          `---
name: scratch
description: simple
requires:
  - ISSUE_ID
---
Issue {{ISSUE_ID}} is in progress.`
        );
        const out = yield* renderPrompt({ name: SCRATCH, vars: { ISSUE_ID: 'PAN-123' } });
        expect(out).toBe('Issue PAN-123 is in progress.');
      })
    );

    it.effect('does NOT HTML-escape values (markdown output, not HTML)', () =>
      Effect.gen(function* () {
        writeScratch(
          `---
name: scratch
description: escape check
requires:
  - DIFF
---
{{DIFF}}`
        );
        const out = yield* renderPrompt({
          name: SCRATCH,
          vars: { DIFF: '<script>alert("xss")</script> & "quoted"' },
        });
        expect(out).toBe('<script>alert("xss")</script> & "quoted"');
      })
    );

    it.effect('renders a section when the variable is a non-empty string and resolves the variable inside', () =>
      Effect.gen(function* () {
        writeScratch(
          `---
name: scratch
description: section context
optional:
  - TASKS
---
{{#TASKS}}Tasks:
{{TASKS}}{{/TASKS}}`
        );
        const out = yield* renderPrompt({ name: SCRATCH, vars: { TASKS: '- task-1\n- task-2' } });
        expect(out).toContain('Tasks:');
        expect(out).toContain('- task-1');
        expect(out).toContain('- task-2');
      })
    );

    it.effect('hides a section when the variable is an empty string', () =>
      Effect.gen(function* () {
        writeScratch(
          `---
name: scratch
description: empty section
optional:
  - TASKS
---
before
{{#TASKS}}should not appear{{/TASKS}}
after`
        );
        const out = yield* renderPrompt({ name: SCRATCH, vars: { TASKS: '' } });
        expect(out).not.toContain('should not appear');
        expect(out).toContain('before');
        expect(out).toContain('after');
      })
    );

    it.effect('hides a section when the variable is undefined and the field is optional', () =>
      Effect.gen(function* () {
        writeScratch(
          `---
name: scratch
description: undefined section
optional:
  - TASKS
---
{{#TASKS}}hidden{{/TASKS}}done`
        );
        const out = yield* renderPrompt({ name: SCRATCH, vars: {} });
        expect(out).toBe('done');
      })
    );

    it.effect('switches between LOCAL and REMOTE blocks via boolean flags', () =>
      Effect.gen(function* () {
        writeScratch(
          `---
name: scratch
description: env switching
optional:
  - LOCAL
  - REMOTE
---
{{#LOCAL}}local-only{{/LOCAL}}{{#REMOTE}}remote-only{{/REMOTE}}`
        );
        const local = yield* renderPrompt({ name: SCRATCH, vars: { LOCAL: true, REMOTE: false } });
        const remote = yield* renderPrompt({ name: SCRATCH, vars: { LOCAL: false, REMOTE: true } });
        expect(local).toBe('local-only');
        expect(remote).toBe('remote-only');
      })
    );

    it.effect('renders Playwright isolation guidance in the uat-agent prompt', () =>
      Effect.gen(function* () {
        const out = yield* renderPrompt({
          name: 'uat-agent',
          vars: {
            ISSUE_ID: 'PAN-611',
            WORKSPACE: '/workspace',
            FRONTEND_URL: 'https://overdeck.localhost',
            API_URL: 'https://overdeck.localhost/api',
            TEST_TOKEN_API: 'test-key',
          },
        });

        expect(out).toContain('## Playwright Isolation');
        expect(out).toContain('isolated Playwright browser instance/profile');
        expect(out).toContain("Never rely on another agent's browser session");
      })
    );

    it.effect('lists research and decision kinds, how they close, and forbids skipping pan task done (PAN-7128)', () =>
      Effect.gen(function* () {
        const planning = yield* renderPrompt({
          name: 'planning',
          vars: {
            ISSUE_ID: 'PAN-7128',
            ISSUE_ID_LOWER: 'pan-7128',
            ISSUE_TITLE: 'Commitless items',
            ISSUE_URL: 'https://example.test/PAN-7128',
            ISSUE_DESCRIPTION: 'x',
            VERSION: '0.0.0',
            MODEL_AUTHOR: 'agent:test',
          },
        });
        expect(planning).toContain('"design" | "spike" | "research" | "decision"');
        expect(planning).toContain('--evidence <path>');
        expect(planning).toContain('--result "<text>"');
        expect(planning).toContain('may be `[]`');
        expect(planning).toContain('Never tell the work agent to skip `pan task done`');
        expect(planning).toContain('`push_policy`');
      })
    );

    it.effect('tells the planner to list expected behavior in the PRD before any work item (PAN-7863)', () =>
      Effect.gen(function* () {
        const planning = yield* renderPrompt({
          name: 'planning',
          vars: {
            ISSUE_ID: 'PAN-7863',
            ISSUE_ID_LOWER: 'pan-7863',
            ISSUE_TITLE: 'Expected behavior',
            ISSUE_URL: 'https://example.test/PAN-7863',
            ISSUE_DESCRIPTION: 'x',
            VERSION: '0.0.0',
            MODEL_AUTHOR: 'agent:test',
          },
        });
        const step = planning.indexOf('### List Expected Behavior First');
        expect(step).toBeGreaterThan(planning.indexOf('### Phase 2'));
        expect(step).toBeLessThan(planning.indexOf('### Task Granularity'));
        expect(planning.slice(step)).toContain('before you write any work item');
        expect(planning.slice(step)).toContain('the first section of the PRD, `## Expected behavior`');
        expect(planning.slice(step)).toContain('"expectedBehaviors": [');
        expect(planning.slice(step)).toContain('You add no condition to get there');
        expect(planning.slice(step)).toContain('Most requests have no inferred entry');
      })
    );

    it.effect('renders MEMORY_CONTEXT in role prompt templates and hides it when empty', () =>
      Effect.gen(function* () {
        const memoryContext = '<overdeck-memory-context>durable context</overdeck-memory-context>';
        const planning = yield* renderPrompt({
          name: 'planning',
          vars: {
            ISSUE_ID: 'PAN-611',
            ISSUE_ID_LOWER: 'pan-611',
            ISSUE_TITLE: 'Memory context',
            ISSUE_URL: 'https://example.test/PAN-611',
            ISSUE_DESCRIPTION: 'Need memory context',
            VERSION: '0.0.0',
            MODEL_AUTHOR: 'agent:test',
            MEMORY_CONTEXT: memoryContext,
          },
        });
        const work = yield* renderPrompt({
          name: 'work',
          vars: {
            ISSUE_ID: 'PAN-611',
            ISSUE_ID_LOWER: 'pan-611',
            BRANCH_NAME: 'feature/pan-611',
            WORKSPACE_PATH: '/workspace',
            LOCAL: true,
            REMOTE: false,
            MEMORY_CONTEXT: memoryContext,
          },
        });
        const review = yield* renderPrompt({
          name: 'review',
          vars: {
            ISSUE_ID: 'PAN-611',
            BRANCH: 'feature/pan-611',
            WORKSPACE: '/workspace',
            DIFF_BASE: 'main',
            IS_POLYREPO: false,
            GIT_DIFF_COMMANDS: 'git diff --name-only main...HEAD',
            GIT_DIFF_FILE_CMD: 'git diff main...HEAD -- <file>',
            API_URL: 'http://localhost:3011',
            RUN_ID: 'agent-pan-611-review-abcdef12',
            MEMORY_CONTEXT: memoryContext,
          },
        });
        const test = yield* renderPrompt({
          name: 'test',
          vars: {
            ISSUE_ID: 'PAN-611',
            BRANCH: 'feature/pan-611',
            WORKSPACE: '/workspace',
            IS_POLYREPO: false,
            TEST_COMMANDS: 'npm test',
            BASELINE_COMMANDS: 'git checkout main && npm test',
            TEST_CONFIG_SUMMARY: 'default test suite',
            TIMEOUT_MS: 600000,
            FEATURE_NAME: 'pan-611',
            DOCKER_PS_FORMAT: '{{.Names}}',
            MEMORY_CONTEXT: memoryContext,
          },
        });
        const merge = yield* renderPrompt({
          name: 'merge',
          vars: {
            ISSUE_ID: 'PAN-611',
            SOURCE_BRANCH: 'feature/pan-611',
            TARGET_BRANCH: 'main',
            PROJECT_PATH: '/workspace',
            DO_PUSH: false,
            DO_BUILD: false,
            API_URL: 'http://localhost:3011',
            MEMORY_CONTEXT: memoryContext,
          },
        });
        const emptyWork = yield* renderPrompt({
          name: 'work',
          vars: {
            ISSUE_ID: 'PAN-611',
            ISSUE_ID_LOWER: 'pan-611',
            BRANCH_NAME: 'feature/pan-611',
            WORKSPACE_PATH: '/workspace',
            LOCAL: true,
            REMOTE: false,
            MEMORY_CONTEXT: '',
          },
        });

        for (const out of [planning, work, review, test, merge]) {
          expect(out).toContain('## Memory Context');
          expect(out).toContain(memoryContext);
        }
        expect(emptyWork).not.toContain('## Memory Context');
        expect(emptyWork).not.toContain('no context found');
      })
    );

    it.effect('renders Playwright isolation guidance in the work prompt', () =>
      Effect.gen(function* () {
        const out = yield* renderPrompt({
          name: 'work',
          vars: {
            ISSUE_ID: 'PAN-611',
            ISSUE_ID_LOWER: 'pan-611',
            BRANCH_NAME: 'feature/pan-611',
            WORKSPACE_PATH: '/workspace',
            LOCAL: true,
            REMOTE: false,
            PROJECT_ROOT: '/project',
            STITCH_DESIGNS: '',
            POLYREPO_CONTEXT: '',
            PENDING_FEEDBACK: '',
            NEW_TRACKER_CONTEXT: '',
          },
        });

        expect(out).toContain('## Playwright Isolation');
        expect(out).toContain('isolated browser instance/profile');
        expect(out).toContain("Never rely on another agent's browser session");
      })
    );

    it.effect('tells the agent to end its turn after pan review request exits 0, not to poll', () =>
      Effect.gen(function* () {
        const out = yield* renderPrompt({
          name: 'work',
          vars: {
            ISSUE_ID: 'PAN-611',
            ISSUE_ID_LOWER: 'pan-611',
            BRANCH_NAME: 'feature/pan-611',
            WORKSPACE_PATH: '/workspace',
            LOCAL: true,
            REMOTE: false,
            PROJECT_ROOT: '/project',
            STITCH_DESIGNS: '',
            POLYREPO_CONTEXT: '',
            PENDING_FEEDBACK: 'Fix the failed test.',
            NEW_TRACKER_CONTEXT: '',
          },
        });

        // PAN-3705: the old wording told the agent to poll `pan show` until it
        // "confirmed the pipeline state change", which it did for ten minutes.
        // Every path that starts the review pipeline is fire-and-forget, so
        // exit 0 IS the confirmation and Overdeck messages the agent after.
        expect(out).toContain('returns as soon as the request is accepted');
        expect(out).toContain('end your turn and wait');
        expect(out).toContain('Do not poll `pan show`, files, or terminals');
        expect(out).not.toContain('pan review pending');
        expect(out).not.toContain('poll that same background terminal until it exits');
      })
    );

    it.effect('renders per-task push instruction for local and remote work prompts', () =>
      Effect.gen(function* () {
        const baseVars = {
          ISSUE_ID: 'PAN-611',
          ISSUE_ID_LOWER: 'pan-611',
          BRANCH_NAME: 'feature/pan-611',
          WORKSPACE_PATH: '/workspace',
          PROJECT_ROOT: '/project',
          STITCH_DESIGNS: '',
          POLYREPO_CONTEXT: '',
          PENDING_FEEDBACK: '',
          NEW_TRACKER_CONTEXT: '',
        };
        const remote = yield* renderPrompt({
          name: 'work',
          vars: { ...baseVars, LOCAL: false, REMOTE: true },
        });
        const local = yield* renderPrompt({
          name: 'work',
          vars: { ...baseVars, LOCAL: true, REMOTE: false },
        });

        expect(remote).toContain('Every completed');
        expect(remote).toContain('git push -u origin "$(git branch --show-current)"');
        expect(remote).toContain('REMOTE_DONE');
        expect(local).toContain('Every completed');
        // PAN-6131: a local (possibly isolated) agent pushes through the host; a remote clone pushes itself.
        expect(local).toContain('`pan task push PAN-611`');
        expect(local).not.toContain('git push -u origin');
        expect(local).not.toContain('REMOTE_DONE');
      })
    );
  });

  describe('fail-loud validation', () => {
    it.effect('fails when a required variable is missing', () =>
      Effect.gen(function* () {
        writeScratch(
          `---
name: scratch
description: requires test
requires:
  - ISSUE_ID
  - WORKSPACE_PATH
---
{{ISSUE_ID}} {{WORKSPACE_PATH}}`
        );
        const err = yield* Effect.flip(
          renderPrompt({ name: SCRATCH, vars: { ISSUE_ID: 'PAN-1' } })
        );
        expect(err.message).toMatch(/requires variables that are missing: WORKSPACE_PATH/);
      })
    );

    it.effect('fails when an unknown variable is passed', () =>
      Effect.gen(function* () {
        writeScratch(
          `---
name: scratch
description: unknown var test
requires:
  - ISSUE_ID
---
{{ISSUE_ID}}`
        );
        const err = yield* Effect.flip(
          renderPrompt({ name: SCRATCH, vars: { ISSUE_ID: 'PAN-1', WROKSPACE: '/tmp' } })
        );
        expect(err.message).toMatch(/unknown variables: WROKSPACE/);
      })
    );

    it.effect('accepts an empty-string value for a required variable (treated as defined)', () =>
      Effect.gen(function* () {
        writeScratch(
          `---
name: scratch
description: empty required
requires:
  - VALUE
---
[{{VALUE}}]`
        );
        const out = yield* renderPrompt({ name: SCRATCH, vars: { VALUE: '' } });
        expect(out).toBe('[]');
      })
    );

    it.effect('accepts a boolean false value for a required variable', () =>
      Effect.gen(function* () {
        writeScratch(
          `---
name: scratch
description: false required
requires:
  - FLAG
---
{{#FLAG}}on{{/FLAG}}{{^FLAG}}off{{/FLAG}}`
        );
        const out = yield* renderPrompt({ name: SCRATCH, vars: { FLAG: false } });
        expect(out).toBe('off');
      })
    );
  });

  describe('live review template', () => {
    const baseReviewVars = {
      ISSUE_ID: 'PAN-999',
      BRANCH: 'feature/pan-999',
      WORKSPACE: '/tmp/repo',
      DIFF_BASE: 'main',
      IS_POLYREPO: false,
      GIT_DIFF_COMMANDS: 'git diff --name-only main...HEAD',
      GIT_DIFF_FILE_CMD: 'git diff main...HEAD -- <file>',
      API_URL: 'http://localhost:3011',
      RUN_ID: 'agent-pan-999-review-abcdef12',
    };

    it.effect('reports stale branches through specialists/done instead of direct review status updates', () =>
      Effect.gen(function* () {
        const out = yield* renderPrompt({
          name: 'review',
          vars: baseReviewVars,
        });
        expect(out).toContain('curl -s -X POST http://localhost:3011/api/specialists/done');
        expect(out).toContain('"specialist":"review","issueId":"PAN-999","status":"passed"');
        expect(out).toContain('"runId":"agent-pan-999-review-abcdef12"');
        expect(out).not.toContain('/api/review/PAN-999/status');
        expect(out).not.toContain('pan tell PAN-999');
      })
    );

    it.effect('reports blocked review results through specialists/done instead of pan tell', () =>
      Effect.gen(function* () {
        const out = yield* renderPrompt({
          name: 'review',
          vars: baseReviewVars,
        });
        expect(out).toContain('"specialist":"review","issueId":"PAN-999","status":"failed"');
        expect(out).toContain('Do NOT message the work agent directly');
        expect(out).not.toContain('pan tell PAN-999');
      })
    );
  });

  describe('live merge template', () => {
    const baseVars = {
      ISSUE_ID: 'PAN-999',
      SOURCE_BRANCH: 'feature/pan-999',
      TARGET_BRANCH: 'main',
      PROJECT_PATH: '/tmp/repo',
      API_URL: 'http://localhost:3011',
    };

    it.effect('renders push+build flow when DO_PUSH and DO_BUILD are true', () =>
      Effect.gen(function* () {
        const out = yield* renderPrompt({
          name: 'merge',
          vars: { ...baseVars, DO_PUSH: true, DO_BUILD: true },
        });
        expect(out).toContain('git push origin main');
        expect(out).toContain('PHASE 4');
        expect(out).toContain('Build the project');
        expect(out).toContain('curl -s -X POST http://localhost:3011/api/specialists/done');
        expect(out).not.toContain('Do NOT push');
      })
    );

    it.effect('renders validation-only flow when DO_PUSH is false', () =>
      Effect.gen(function* () {
        const out = yield* renderPrompt({
          name: 'merge',
          vars: { ...baseVars, DO_PUSH: false, DO_BUILD: false },
        });
        expect(out).toContain('Do NOT push to main');
        expect(out).toContain('NEVER push to `main`');
        expect(out).not.toContain('13. PUSH');
        expect(out).not.toContain('Build the project');
      })
    );

    it.effect('hides done-report when SKIP_DONE_REPORT is true', () =>
      Effect.gen(function* () {
        const out = yield* renderPrompt({
          name: 'merge',
          vars: {
            ...baseVars,
            DO_PUSH: true,
            DO_BUILD: true,
            SKIP_DONE_REPORT: true,
          },
        });
        expect(out).toContain('DO NOT call `/api/specialists/done`');
        expect(out).not.toContain('curl -s -X POST http://localhost:3011/api/specialists/done');
      })
    );

    it.effect('renders polyrepo header when IS_POLYREPO is true', () =>
      Effect.gen(function* () {
        const out = yield* renderPrompt({
          name: 'merge',
          vars: {
            ...baseVars,
            DO_PUSH: false,
            DO_BUILD: false,
            IS_POLYREPO: true,
            POLYREPO_DIRS: 'frontend, backend',
          },
        });
        expect(out).toContain('POLYREPO project');
        expect(out).toContain('frontend, backend');
      })
    );
  });
});
