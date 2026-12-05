/**
 * PAN-4280 — Home composer intent order and the discuss-first seed prompt.
 *
 * `buildHomeIntents` implements decision D2's fixed row order for both Homes;
 * `seedDiscussPrompt` moved here verbatim from `components/simple/TalkItThrough.tsx`,
 * which now just re-exports it (D8).
 */
import type { Harness } from '../chat/ModelPicker';
import type { LauncherIntent } from '../Stage/HomePane/Launcher';
import type { UiMode } from '../../lib/simple/uiMode';
import { currentPlatform, type Platform } from '../../lib/shortcuts/keys';

export const HOME_AGENT_LABELS: Record<Harness, string> = {
  'claude-code': 'Claude Code',
  pi: 'Pi',
  ohmypi: 'oh-my-pi',
  codex: 'Codex',
  acp: 'ACP',
  opencode: 'OpenCode',
  'kimi-code': 'Kimi Code',
  muse: 'Muse Code',
  'prime-agent': 'Prime Agent',
  grok: 'Grok Build',
  antigravity: 'Antigravity',
};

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

/** The editor placeholder; `@ files` is offered only inside a project. */
export function homeEditorHint(hasProject: boolean): string {
  return hasProject
    ? 'Ask anything, or describe what to build. @ files'
    : 'Ask anything, or describe what to build.';
}

/** The "When you send" routes in menu order: conversation, talk, terminal, then codex when offered. */
export function homeSendRoutes(opts: {
  where: string;
  codexAvailable: boolean;
  harness?: Harness;
  platform?: Platform;
}): HomeRoute[] {
  const { where, codexAvailable, harness, platform = currentPlatform() } = opts;
  const routes: HomeRoute[] = [
    { id: 'conversation', label: 'Start a conversation', sub: `Answers ${where}` },
    { id: 'talk', label: 'Talk it through first', sub: 'Discuss the idea. It files an issue only when you say so.' },
    { id: 'terminal', label: 'Run in a terminal', sub: `Runs the text as a command ${where}` },
  ];
  if (codexAvailable && harness !== 'codex') {
    routes.push({ id: 'codex', label: 'Ask Codex', sub: 'Starts a Codex conversation instead' });
  }
  return routes.map((route) => {
    const keycap = homeRouteKeycap(route.id, platform);
    return keycap ? { ...route, keycap } : route;
  });
}

export function buildHomeIntents(opts: {
  mode: UiMode;
  harness?: Harness;
  codexAvailable: boolean;
}): LauncherIntent[] {
  const { mode, harness, codexAvailable } = opts;

  const intents: LauncherIntent[] = [
    harness
      ? { id: harness, kind: 'agent', agentName: HOME_AGENT_LABELS[harness], keys: '↵' }
      : { id: 'agent', kind: 'agent', keys: '↵' },
    { id: 'terminal', kind: 'terminal', keys: '⌃↵' },
  ];

  if (codexAvailable && harness !== 'codex') {
    intents.push({ id: 'codex', kind: 'agent', agentName: 'Codex', keys: '⌘⇧↵' });
  }

  if (mode === 'simple') {
    intents.push({ id: 'talk', kind: 'talk' });
  }

  return intents;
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
