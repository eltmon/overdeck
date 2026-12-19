import { describe, expect, it } from 'vitest';
import { loadPromptFile } from '../../../evals/lib/prompt-harness.js';

describe('prompt load-bearing rails', () => {
  describe('roles/flywheel.md', () => {
    const prompt = loadPromptFile('roles/flywheel.md');

    it('requires the author/assignee gate', () => {
      expect(prompt).toMatch(/Author\/assignee gate/i);
      expect(prompt).toMatch(/author\.login\s*∈/);
    });

    it('treats vetoed as absolute', () => {
      expect(prompt).toMatch(/`vetoed` is absolute/i);
    });

    it('sets a saturation cap via maxAgents', () => {
      expect(prompt).toMatch(/Saturation cap/i);
      expect(prompt).toMatch(/maxAgents/);
    });

    it('defines the auto_pickup_backlog switch', () => {
      expect(prompt).toContain('auto_pickup_backlog');
    });

    it('states the auto-pickable predicate', () => {
      expect(prompt).toMatch(/ready && planned && \(released \|\| auto_pickup_backlog \|\| activeBookMember\)/);
    });

    it('gates recovery verbs on a root-cause hypothesis', () => {
      expect(prompt).toMatch(/A recovery verb moves one instance/i);
      expect(prompt).toMatch(/root-cause hypothesis/i);
    });

    it('treats recurrence as the step-back signal', () => {
      expect(prompt).toMatch(/Recurrence is the step-back signal/i);
      expect(prompt).toMatch(/machinery is itself the\s+symptom/i);
    });

    it('treats troubled agents as diagnosis targets, not resume targets', () => {
      expect(prompt).toMatch(/diagnosis target, not a resume target/i);
    });
  });

  describe('roles/review.md', () => {
    const prompt = loadPromptFile('roles/review.md');

    it('defines the canonical synthesis blocker format', () => {
      expect(prompt).toContain('### [correctness] <title> — `path/to/file.ts:42`');
    });

    it('signals blocked status through the CLI', () => {
      expect(prompt).toMatch(/pan admin specialists done review.*--status blocked/);
    });

    it('signals passed status through the CLI', () => {
      expect(prompt).toMatch(/pan admin specialists done review.*--status passed/);
    });

    it('threads the review run ID into verdict signals', () => {
      expect(prompt).toMatch(/pan admin specialists done review.*--run-id "<runId>"/);
    });
  });

  describe('sync-sources/skills/pan-flywheel/SKILL.md', () => {
    const prompt = loadPromptFile('sync-sources/skills/pan-flywheel/SKILL.md');

    it('documents the auto_pickup_backlog switch', () => {
      expect(prompt).toContain('auto_pickup_backlog');
    });

    it('documents require_uat_before_merge', () => {
      expect(prompt).toContain('require_uat_before_merge');
    });

    it('names a failed report push in needs-you and still stops', () => {
      expect(prompt).toContain('report not pushed: <reason>');
      expect(prompt).toContain('whether or not the push succeeded');
    });
  });
});
