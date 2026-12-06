/**
 * PAN-4280 / PAN-6032 — the Home composer's send routes, keycaps and copy,
 * the same in both modes (D-8), and the discuss-first seed prompt.
 * `seedDiscussPrompt` moved here verbatim from `components/simple/TalkItThrough.tsx`,
 * which now just re-exports it (PAN-4280 D8).
 */
import { getHarnessBehavior, type HarnessSkillMention } from '@overdeck/contracts';
import type { Harness } from '../chat/ModelPicker';
import { composerPromptHint, skillMentionInsert } from '../chat/composerTriggers';
import { currentPlatform, type Platform } from '../../lib/shortcuts/keys';

// ─── PAN-6032: send routes and composer copy, the same in both modes (D-8) ───

export type HomeRouteId = 'conversation' | 'talk' | 'terminal' | 'codex';

export interface HomeRoute {
  id: HomeRouteId;
  label: string;
  sub: string;
  keycap?: string;
}

export const HOME_TALK_LINK = 'Not sure yet? Talk it through first';

/** The keyboard chord for a route, as shown in the send menu and hint line. Talk has none. */
export function homeRouteKeycap(id: HomeRouteId, platform: Platform = currentPlatform()): string | undefined {
  switch (id) {
    case 'conversation':
      return '↵';
    case 'terminal':
      return platform === 'mac' ? '⌘↵' : 'Ctrl ↵';
    case 'codex':
      return platform === 'mac' ? '⌘⇧↵' : 'Ctrl ⇧ ↵';
    case 'talk':
      return undefined;
  }
}

/** 'in <project>' or 'in your home folder' when no project is chosen. */
export function homeWhere(projectLabel: string | undefined): string {
  return projectLabel ? `in ${projectLabel}` : 'in your home folder';
}

/**
 * The editor placeholder (PAN-6034 FR-15): Home's lead, then the triggers that
 * work, in the conversation composer's order and wording. `@ files` needs a
 * project; `$ skills` needs a harness with a skill mention form.
 */
export function homeEditorHint(hasProject: boolean, harness: Harness = 'claude-code'): string {
  return composerPromptHint(
    { files: hasProject, skills: getHarnessBehavior(harness).capabilities.skillMention !== null, commands: true },
    'Ask anything, or describe what to build',
  );
}

/** The "When you send" routes in menu order: conversation, talk, terminal, then codex when offered. */
export const TERMINAL_ATTACHMENTS_SUB = "A terminal can't read attachments, so they are left out";
export const TERMINAL_SKILLS_SUB = 'Skills only run in a conversation';

/** PAN-6034 FR-9: "Sends /bug-fix as $bug-fix" when the selected harness writes skills as /name. */
function codexSub(pickedSkills: readonly string[], skillForm: HarnessSkillMention | null): string {
  if (skillForm !== 'slash' || pickedSkills.length === 0) return 'Starts a Codex conversation instead';
  const as = (form: HarnessSkillMention) => pickedSkills.map((name) => skillMentionInsert(name, form).trimEnd()).join(' ');
  return `Sends ${as('slash')} as ${as('dollar')}`;
}

export function homeSendRoutes(opts: {
  where: string;
  codexAvailable: boolean;
  harness?: Harness;
  platform?: Platform;
  /** PAN-6034 FR-4: attachments in the draft; the terminal route leaves them out. */
  attachments?: number;
  /** PAN-6034 FR-9, FR-10: picked skills still in the text, and the selected harness's mention form. */
  pickedSkills?: readonly string[];
  skillForm?: HarnessSkillMention | null;
}): HomeRoute[] {
  const { where, codexAvailable, harness, platform = currentPlatform(), attachments = 0, pickedSkills = [], skillForm = null } = opts;
  const terminalSub = attachments > 0
    ? TERMINAL_ATTACHMENTS_SUB
    : pickedSkills.length > 0 ? TERMINAL_SKILLS_SUB : `Runs the text as a command ${where}`;
  const routes: HomeRoute[] = [
    { id: 'conversation', label: 'Start a conversation', sub: `Answers ${where}` },
    { id: 'talk', label: 'Talk it through first', sub: 'Discuss the idea. It files an issue only when you say so.' },
    { id: 'terminal', label: 'Run in a terminal', sub: terminalSub },
  ];
  if (codexAvailable && harness !== 'codex') {
    routes.push({ id: 'codex', label: 'Ask Codex', sub: codexSub(pickedSkills, skillForm) });
  }
  return routes.map((route) => {
    const keycap = homeRouteKeycap(route.id, platform);
    return keycap ? { ...route, keycap } : route;
  });
}

export function seedDiscussPrompt(description: string): string {
  return [
    'I want to discuss a possible task with you first — do not file anything yet.',
    '',
    'The task idea, in my words:',
    '"""',
    description.trim(),
    '"""',
    '',
    'Discuss it with me: ask what you need to know, point out what is underspecified or wrong, and help me sharpen it.',
    'Only when I explicitly say it is ready (e.g. "file it"), file it as an issue in the tracker with a good title and body based on our discussion, and give me the issue link (e.g. PAN-1234).',
  ].join('\n');
}
