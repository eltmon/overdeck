/**
 * The composer's / menu lists installed skills as /<name> rows on every
 * harness that can run them; a pick inserts the harness's own form
 * (PAN-7868, `skillInvocation` capability). The list is scoped to the open
 * conversation's own launch context (cwd, issue) and per-conversation
 * overrides, resolved server-side by
 * GET /api/skills/overrides?conversation=&cwd=&issue= (PAN-5347 WI-2).
 *
 * The composer's $ menu (PAN-5662) lists the same skills on harnesses that
 * declare `skillMention`; useSkillMentionCommands shares the fetch below.
 */
import { useEffect, useRef, useState } from 'react';
import {
  COMPOSER_INTERCEPTED_SKILL_NAMES,
  getHarnessBehavior,
  skillInvocationText,
  type HarnessName,
  type HarnessSkillInvocation,
} from '@overdeck/contracts';
import type { SlashCommand } from './slashCommandTypes';

export const SKILLS_CATEGORY = 'Skills';

export { COMPOSER_INTERCEPTED_SKILL_NAMES };

export const EMPTY_SKILL_COMMANDS = Object.freeze([]) as readonly SlashCommand[];

export interface SkillSlashContext {
  conversationName?: string;
  cwd?: string;
  issueId?: string;
  /** PAN-6034: Home with a project chosen — the skills a new conversation in that project gets. */
  projectKey?: string;
  /** PAN-6034: Home with no project — the global skill list (an empty query). */
  global?: true;
}

/**
 * Structural param (no `Conversation` import): a linked or vault-browse row
 * never launches, so it has no skill scope; otherwise a real conversation
 * (positive id) contributes its name, and any cwd/issue contribute theirs.
 * `undefined` when neither a conversation name nor a cwd apply.
 */
export function skillContextForConversation(conv: {
  id: number;
  name: string;
  cwd: string;
  issueId: string | null;
  origin?: string;
}): SkillSlashContext | undefined {
  if (conv.origin === 'linked' || conv.origin === 'vault') return undefined;
  const conversationName = conv.id > 0 ? conv.name : undefined;
  const cwd = conv.cwd || undefined;
  if (!conversationName && !cwd) return undefined;
  return { conversationName, cwd, issueId: conv.issueId ?? undefined };
}

/** Only the fields set on `context` become query params. */
export function skillContextQuery(context: SkillSlashContext): URLSearchParams {
  const params = new URLSearchParams();
  if (context.conversationName) params.set('conversation', context.conversationName);
  if (context.cwd) params.set('cwd', context.cwd);
  if (context.issueId) params.set('issue', context.issueId);
  if (context.projectKey) params.set('project', context.projectKey);
  return params;
}

interface SkillOverridesResponseLike {
  skills: ReadonlyArray<{ name: string; description?: string; enabled: boolean; origin?: string; userInvoked?: boolean }>;
}

/** The model never sees a skill only a person may start, so a sentence cannot run it (PAN-7868 D-8). */
function skillDisabledReason(form: HarnessSkillInvocation | null, userInvoked: boolean, harnessLabel: string): string | null {
  if (form === null) return `${harnessLabel} can't run skills in Overdeck.`;
  if (form === 'sentence' && userInvoked) return `Only a typed command starts this skill, and ${harnessLabel} has none for it.`;
  return null;
}

/**
 * Every enabled, non-intercepted catalog skill (core included), sorted by name; personal skills are
 * tagged "yours". The label is always /<name>, what the person typed; the insert is the harness's form.
 * A skill the harness cannot run carries the reason (PAN-7868).
 */
export function toSkillSlashCommands(
  body: SkillOverridesResponseLike,
  form: HarnessSkillInvocation | null,
  harnessLabel = 'This harness',
): SlashCommand[] {
  return body.skills
    .filter(skill => skill.enabled && !COMPOSER_INTERCEPTED_SKILL_NAMES.has(skill.name))
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(skill => {
      const disabledReason = skillDisabledReason(form, skill.userInvoked === true, harnessLabel);
      return {
        id: `skill-${skill.name}`,
        label: `/${skill.name}`,
        description: skill.description ?? '',
        insert: skillInvocationText(skill.name, form ?? 'slash', 'start'),
        ...(form === 'sentence' ? { insertInline: skillInvocationText(skill.name, form, 'inline') } : {}),
        category: SKILLS_CATEGORY,
        ...(skill.origin === 'personal' ? { tag: 'yours' } : {}),
        ...(disabledReason ? { disabledReason } : {}),
      };
    });
}

async function fetchSkillStates(context: SkillSlashContext, signal?: AbortSignal): Promise<SkillOverridesResponseLike> {
  const query = skillContextQuery(context);
  const response = await fetch(`/api/skills/overrides?${query.toString()}`, { signal });
  if (!response.ok) throw new Error(`GET /api/skills/overrides failed: ${response.status}`);
  return response.json();
}

export interface UseSkillSlashCommandsOptions {
  harness: HarnessName;
  context: SkillSlashContext | undefined;
  /** The composer's / menu is open and showing this context's commands. */
  active: boolean;
}

/**
 * Plain fetch, not React Query: the / menu is a rare, user-driven open, not
 * a polled surface. Fetches once per false→true transition of `active`,
 * keeping the previous list (or EMPTY_SKILL_COMMANDS) on failure; resets to
 * EMPTY_SKILL_COMMANDS whenever the context's query key changes. The fetched
 * skills are mapped to the target's form at render, so another harness needs
 * no new fetch; a null target lists nothing.
 */
function useSkillCommandsFetch(
  target: { form: HarnessSkillInvocation | null; harnessLabel: string } | null,
  context: SkillSlashContext | undefined,
  active: boolean,
): readonly SlashCommand[] {
  const query = context ? skillContextQuery(context).toString() : '';
  // A global context has an empty query but is still a scope (PAN-6034).
  const key = query === '' && context?.global ? 'global' : query;
  const enabled = key !== '' && target !== null;
  const [body, setBody] = useState<SkillOverridesResponseLike | null>(null);
  const wasActiveRef = useRef(false);
  const warnedRef = useRef(false);

  useEffect(() => {
    setBody(null);
  }, [key]);

  useEffect(() => {
    if (!enabled) {
      wasActiveRef.current = active;
      return;
    }
    const justActivated = active && !wasActiveRef.current;
    wasActiveRef.current = active;
    if (!justActivated || !context) return;

    const controller = new AbortController();
    fetchSkillStates(context, controller.signal)
      .then(setBody)
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if (warnedRef.current) return;
        warnedRef.current = true;
        console.warn('[skillSlashCommands] skills unavailable:', error);
      });
    return () => controller.abort();
    // `context` is intentionally omitted: `key` already encodes its value.
  }, [active, enabled, key]);

  return enabled && body ? toSkillSlashCommands(body, target.form, target.harnessLabel) : EMPTY_SKILL_COMMANDS;
}

/** The / menu's skills, also on a harness that cannot run them: the menu shows those greyed out (PAN-7868). */
export function useSkillSlashCommands({ harness, context, active }: UseSkillSlashCommandsOptions): readonly SlashCommand[] {
  const { capabilities, displayName } = getHarnessBehavior(harness);
  return useSkillCommandsFetch({ form: capabilities.skillInvocation, harnessLabel: displayName }, context, active);
}

/**
 * The $ menu's skills (PAN-5662): the same `/`-shaped skill commands, fetched
 * only on harnesses that declare a `skillMention` form. The caller maps them
 * to the harness's insert form with toSkillMentionItems.
 */
export function useSkillMentionCommands({ harness, context, active }: UseSkillSlashCommandsOptions): readonly SlashCommand[] {
  const { capabilities, displayName } = getHarnessBehavior(harness);
  return useSkillCommandsFetch(capabilities.skillMention === null ? null : { form: 'slash', harnessLabel: displayName }, context, active);
}
