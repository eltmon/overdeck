/**
 * What each pipeline role starts with on Claude Code (PAN-7457).
 *
 * By default a pipeline agent sees the descriptions of the core skills and of its
 * role's list only, because each one costs tokens. Every other skill is `name-only`: the Skill tool
 * still loads it, but its description costs no tokens. It is never `off`, because an `off` skill
 * answers a call with an error.
 *
 * A leaf without Overdeck imports: `./launcher-lines.ts` imports it.
 */

export type PipelineRole = 'plan' | 'work' | 'review' | 'test' | 'worker' | 'sequencer';

/** The skills whose description a role keeps, beside `CORE_SKILLS`. */
export const ROLE_SKILLS: Record<PipelineRole, readonly string[]> = {
  work: ['pan-browser', 'pan-commit', 'pan-dev', 'pan-review', 'pan-style-guide', 'pan-sync-main', 'semgrep'],
  plan: ['pan-browser', 'pan-map', 'pan-style-guide'],
  review: ['pan-style-guide', 'semgrep'],
  test: ['pan-browser', 'pan-dev'],
  worker: ['pan-browser', 'pan-commit', 'pan-style-guide'],
  sequencer: [],
};

/**
 * Skills that Claude Code brings itself, so the skill catalog does not list them.
 * One that is missing here just keeps its description.
 */
export const CLAUDE_BUILTIN_SKILLS: readonly string[] = [
  'dataviz', 'update-config', 'keybindings-help', 'simplify', 'fewer-permission-prompts', 'claude-approvals',
  'loop', 'schedule', 'eval-builder', 'claude-api', 'workflow-authoring', 'claude-in-chrome', 'run',
  'plugin-authoring', 'init', 'security-review', 'ship-local', 'steward',
  // Synced from the user's claude.ai account.
  'android-widget-builder', 'built-in-browser', 'chrome-browser', 'computer-use', 'anthropic-skills:deep-research',
  'docs', 'docx', 'google-workspace', 'import-memory', 'iphone-widget-builder', 'morning', 'pdf', 'pptx',
  'anthropic-skills:skill-creator', 'xlsx',
];

/**
 * The pipeline role of a launch. Undefined for a conversation, a remote launch and any other role.
 * A conversation launches with `role: 'work'`, so `spawnMode` decides before the role does.
 */
export function launchPipelineRole(config: { role?: string; spawnMode?: string }): PipelineRole | undefined {
  if (config.spawnMode === 'conversation' || config.spawnMode === 'remote') return undefined;
  const { role } = config;
  return role !== undefined && Object.prototype.hasOwnProperty.call(ROLE_SKILLS, role) ? (role as PipelineRole) : undefined;
}
