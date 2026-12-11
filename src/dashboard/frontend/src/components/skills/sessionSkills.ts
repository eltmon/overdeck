/**
 * PAN-6239: the Skills panel's client module. Response types for
 * GET /api/conversations/:name/skills and GET /api/agents/:id/skills (the
 * server's EffectiveSkillSet, src/lib/skill-overrides/effective-skills.ts),
 * the fetch hook, the store that opens the panel from any header or menu, and
 * the label helpers whose wording the operator approved in
 * docs/design/skills-panel-mockup.html.
 */
import { useQuery } from '@tanstack/react-query';
import { create } from 'zustand';

export type SkillApplyOutcome = 'hot' | 'sent' | 'queued' | 'needs-restart' | 'restarted' | 'next-launch' | 'unchanged';

export type SkillLiveState =
  | 'loaded'
  | 'loads-on-reload'
  | 'reload-sent'
  | 'loads-on-restart'
  | 'unloads-on-reload'
  | 'unloads-on-restart'
  | 'hidden-at-launch'
  | 'next-launch'
  | 'off'
  | 'unknown';

export type SkillSource =
  | 'core'
  | 'conversation'
  | 'issue'
  | 'project'
  | 'global'
  | 'issue-pack'
  | 'project-pack'
  | 'global-pack'
  | 'default';

export interface EffectiveSkill {
  id: string;
  name: string;
  description: string;
  kind: 'native' | 'pack';
  packId: string | null;
  packName: string | null;
  origin: 'overdeck' | 'personal' | 'project' | 'pack';
  core: boolean;
  optIn: boolean;
  on: boolean;
  source: SkillSource;
  live: SkillLiveState;
  hiddenBy: 'deft' | 'semgrep' | null;
  userInvoked: boolean;
  invocation: string | null;
  inheritedOn: boolean | null;
  notCached: boolean;
}

export interface EffectivePack {
  id: string;
  name: string;
  cached: boolean;
  on: boolean;
  source: 'global' | 'project' | 'issue' | 'default';
  skillCount: number;
  onCount: number;
  inheritedOn: boolean | null;
}

export interface EffectiveSkillSet {
  harness: string;
  running: boolean;
  appliesSkills: boolean;
  liveKnown: boolean;
  changeTarget: { kind: 'conversation'; name: string } | { kind: 'issue'; issueId: string } | null;
  count: number;
  skills: EffectiveSkill[];
  packs: EffectivePack[];
}

/** Both read routes answer `harness`, `running` and `effective`; the rest names the session. */
export interface SessionSkillsResponse {
  harness: string;
  running: boolean;
  effective: EffectiveSkillSet;
  conversation?: string;
  skillOverrides?: Record<string, boolean>;
  agent?: string;
  issueId?: string;
  role?: string;
}

export type SkillsTarget =
  | { kind: 'conversation'; name: string; label: string }
  | { kind: 'agent'; id: string; label: string };

function targetKey(target: SkillsTarget): string {
  return target.kind === 'conversation' ? target.name : target.id;
}

export function sessionSkillsPath(target: SkillsTarget): string {
  return target.kind === 'conversation'
    ? `/api/conversations/${encodeURIComponent(target.name)}/skills`
    : `/api/agents/${encodeURIComponent(target.id)}/skills`;
}

export class SessionSkillsError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

function isSessionSkillsResponse(body: unknown): body is SessionSkillsResponse {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return false;
  const effective = (body as { effective?: unknown }).effective;
  return (
    typeof effective === 'object' &&
    effective !== null &&
    Array.isArray((effective as { skills?: unknown }).skills) &&
    Array.isArray((effective as { packs?: unknown }).packs) &&
    typeof (effective as { count?: unknown }).count === 'number'
  );
}

/** Throws a SessionSkillsError for a non-2xx answer or a body that is not a skill set (an older server, a stub). */
export async function fetchSessionSkills(target: SkillsTarget): Promise<SessionSkillsResponse> {
  const res = await fetch(sessionSkillsPath(target));
  const body = (await res.json().catch(() => null)) as unknown;
  if (!res.ok) {
    const error = typeof body === 'object' && body !== null ? (body as { error?: unknown }).error : undefined;
    throw new SessionSkillsError(typeof error === 'string' ? error : `HTTP ${res.status}`, res.status);
  }
  if (!isSessionSkillsResponse(body)) throw new SessionSkillsError('The server did not answer with a skill set', res.status);
  return body;
}

export function sessionSkillsQueryKey(target: SkillsTarget): readonly [string, string, string] {
  return ['session-skills', target.kind, targetKey(target)] as const;
}

/** NFR-4: only the open conversation or agent fetches; rows never call this. */
export function useSessionSkills(target: SkillsTarget, opts: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: sessionSkillsQueryKey(target),
    queryFn: () => fetchSessionSkills(target),
    staleTime: 30_000,
    retry: false,
    enabled: opts.enabled ?? true,
  });
}

interface SkillsPanelState {
  target: SkillsTarget | null;
  open: (target: SkillsTarget) => void;
  close: () => void;
}

/** One host in main.tsx renders the panel, so it outlives the menu or header that opened it. */
export const useSkillsPanelStore = create<SkillsPanelState>((set) => ({
  target: null,
  open: (target) => set({ target }),
  close: () => set({ target: null }),
}));

function countSkills(n: number): string {
  return `${n} ${n === 1 ? 'skill' : 'skills'}`;
}

/**
 * The sentence for each apply answer. `change` is what the click did: `add` (moved unchanged from
 * the Add skills dialog), `off`, or `refresh` (Apply now); the off and refresh wording is the one the
 * operator approved in the mockup.
 */
export function outcomeSentence(
  outcome: SkillApplyOutcome,
  count: number,
  label: string,
  change: 'add' | 'off' | 'refresh' = 'add',
): string {
  const n = countSkills(count);
  if (change === 'off') {
    switch (outcome) {
      case 'hot':
        return `Turned off ${n} in ${label}. They are unloaded now.`;
      case 'sent':
        return `Turned off ${n} in ${label} and sent /reload-plugins; the reload was not confirmed. Check the conversation.`;
      case 'queued':
        return `Turned off ${n} in ${label}. The reload runs when its current turn ends.`;
      case 'needs-restart':
        return `Saved ${n} as off on ${label}. This conversation must restart to unload them; Restart and load resumes it with its history.`;
      case 'restarted':
        return `Turned off ${n} in ${label} and resumed it.`;
      case 'next-launch':
        return `Saved ${n} as off on ${label}. They stay off when it resumes.`;
      case 'unchanged':
        return `${label} already has these skills off.`;
    }
  }
  if (change === 'refresh') {
    switch (outcome) {
      case 'hot':
        return `Reloaded ${n} in ${label}. They match its settings now.`;
      case 'sent':
        return `Sent /reload-plugins to ${label}; the reload was not confirmed. Check the conversation.`;
      case 'queued':
        return `${label} reloads its skills when its current turn ends.`;
      case 'needs-restart':
        return `${label} must restart to load these skills; Restart and load resumes it with its history.`;
      case 'restarted':
        return `Resumed ${label} with its history. Its skills match its settings now.`;
      case 'next-launch':
        return `${label} loads these skills when it resumes.`;
      case 'unchanged':
        return `${label} already matches its settings.`;
    }
  }
  switch (outcome) {
    case 'hot':
      return `Added ${n} to ${label}. They are available now.`;
    case 'sent':
      return `Added ${n} to ${label} and sent /reload-plugins; the reload was not confirmed. Check the conversation.`;
    case 'queued':
      return `Added ${n} to ${label}. The reload runs when its current turn ends.`;
    case 'needs-restart':
      return `Saved ${n} on ${label}. This conversation must restart to load them; Restart and load resumes it with its history.`;
    case 'restarted':
      return `Added ${n} to ${label} and resumed it.`;
    case 'next-launch':
      return `Saved ${n} on ${label}. They load when it resumes.`;
    case 'unchanged':
      return `${label} already has these skills.`;
  }
}

/** FR-5: an agent change is saved for the issue and loads at the agent's next launch. */
export function agentSavedSentence(issueId: string, label: string): string {
  return `Saved for every agent on ${issueId}. The ${label} loads it at its next launch.`;
}

/**
 * PAN-6300: the sentence for one skill's switch on a conversation, naming the skill so the
 * operator sees which row changed. Pack switches and Apply now keep `outcomeSentence`.
 */
export function skillOutcomeSentence(
  outcome: SkillApplyOutcome,
  skill: string,
  label: string,
  change: 'add' | 'off',
): string {
  if (change === 'off') {
    switch (outcome) {
      case 'hot':
        return `Turned off ${skill} in ${label}. It is unloaded now.`;
      case 'sent':
        return `Turned off ${skill} in ${label} and sent /reload-plugins; the reload was not confirmed. Check the conversation.`;
      case 'queued':
        return `Turned off ${skill} in ${label}. The reload runs when its current turn ends.`;
      case 'needs-restart':
        return `Saved ${skill} as off on ${label}. This conversation must restart to unload it; Restart and load resumes it with its history.`;
      case 'restarted':
        return `Turned off ${skill} in ${label} and resumed it.`;
      case 'next-launch':
        return `Saved ${skill} as off on ${label}. It stays off when the conversation resumes.`;
      case 'unchanged':
        return `${label} already has ${skill} off.`;
    }
  }
  switch (outcome) {
    case 'hot':
      return `Added ${skill} to ${label}. It is available now.`;
    case 'sent':
      return `Added ${skill} to ${label} and sent /reload-plugins; the reload was not confirmed. Check the conversation.`;
    case 'queued':
      return `Added ${skill} to ${label}. The reload runs when its current turn ends.`;
    case 'needs-restart':
      return `Saved ${skill} on ${label}. This conversation must restart to load it; Restart and load resumes it with its history.`;
    case 'restarted':
      return `Added ${skill} to ${label} and resumed it.`;
    case 'next-launch':
      return `Saved ${skill} on ${label}. It loads when the conversation resumes.`;
    case 'unchanged':
      return `${label} already has ${skill}.`;
  }
}

/** PAN-6300: one skill's switch for an issue agent, naming the skill and its new value. */
export function agentSkillSavedSentence(skill: string, on: boolean, issueId: string, label: string): string {
  return on
    ? `Saved ${skill} as on for every agent on ${issueId}. The ${label} loads it at its next launch.`
    : `Saved ${skill} as off for every agent on ${issueId}. The ${label} starts without it at its next launch.`;
}

export function originLabel(skill: Pick<EffectiveSkill, 'origin' | 'packName'>): string {
  switch (skill.origin) {
    case 'overdeck':
      return 'Overdeck skill';
    case 'personal':
      return 'Your skill';
    case 'project':
      return 'Project skill';
    case 'pack':
      return `Pack ${skill.packName ?? ''}`.trim();
  }
}

export function sourceLabel(skill: Pick<EffectiveSkill, 'source' | 'kind'>): string {
  switch (skill.source) {
    case 'core':
      return 'Always on';
    case 'conversation':
      return 'This conversation';
    case 'issue':
      return 'Issue setting';
    case 'project':
      return 'Project setting';
    case 'global':
      return 'Machine setting';
    case 'issue-pack':
      return 'Pack on for this issue';
    case 'project-pack':
      return 'Pack on for this project';
    case 'global-pack':
      return 'Pack on for this machine';
    case 'default':
      return skill.kind === 'pack' ? 'Off by default' : 'On by default';
  }
}

export function liveLabel(skill: Pick<EffectiveSkill, 'live' | 'hiddenBy'>): string {
  switch (skill.live) {
    case 'loaded':
      return 'Loaded';
    case 'loads-on-reload':
      return 'On · loads after a reload';
    case 'reload-sent':
      return 'Reload sent, not confirmed';
    case 'loads-on-restart':
      return 'On · loads after a restart';
    case 'unloads-on-reload':
      return 'Off · still loaded until a reload';
    case 'unloads-on-restart':
      return 'Off · still loaded until a restart';
    case 'hidden-at-launch':
      return `Hidden at launch by ${skill.hiddenBy === 'semgrep' ? 'Semgrep' : 'Deft'}`;
    case 'next-launch':
      return 'On · loads at next launch';
    case 'off':
      return 'Off';
    case 'unknown':
      return 'Live state unknown';
  }
}

export function whoRunsLabel(skill: Pick<EffectiveSkill, 'userInvoked' | 'invocation'>): string {
  if (!skill.userInvoked) return 'The agent can use this skill';
  if (skill.invocation) return `You run this: type ${skill.invocation} in the conversation`;
  return 'You run this; this harness has no typed skill command';
}
