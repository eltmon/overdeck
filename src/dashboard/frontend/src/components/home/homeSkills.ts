/**
 * PAN-6034 (WI-13): Home's skill helpers. Pure apart from localStorage.
 *
 * - Recent skills (FR-12): up to five names in `overdeck:home-recent-skills`,
 *   most recent first, no duplicates.
 * - Picked skills (FR-9, D-4): only skills picked from a menu are tracked or
 *   rewritten. Typed text that looks like `/name` or `$name` (`/usr`,
 *   `$HOME`) is never touched.
 */
import type { HarnessSkillMention } from '@overdeck/contracts';
import { skillMentionInsert } from '../chat/composerTriggers';

export const HOME_RECENT_SKILLS_KEY = 'overdeck:home-recent-skills';
const MAX_RECENT_SKILLS = 5;

export function loadRecentSkills(): string[] {
  try {
    const raw = localStorage.getItem(HOME_RECENT_SKILLS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((name): name is string => typeof name === 'string').slice(0, MAX_RECENT_SKILLS) : [];
  } catch {
    return [];
  }
}

/** Moves `name` to the front of the recents and returns the new list. */
export function rememberSkill(name: string): string[] {
  const next = [name, ...loadRecentSkills().filter((existing) => existing !== name)].slice(0, MAX_RECENT_SKILLS);
  try {
    localStorage.setItem(HOME_RECENT_SKILLS_KEY, JSON.stringify(next));
  } catch {
    // storage full or unavailable: the menu still works, just without recents
  }
  return next;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A whole `/name` or `$name` token: after the start or whitespace, before the end or whitespace. */
function mentionTokenPattern(name: string): RegExp {
  return new RegExp(`(^|\\s)[/$]${escapeRegExp(name)}(?=\\s|$)`, 'g');
}

/** The picked skill names still written in `text` as whole tokens. */
export function pickedInText(picked: readonly string[], text: string): string[] {
  return picked.filter((name) => mentionTokenPattern(name).test(text));
}

/**
 * Rewrites each picked skill's token into `toForm` (`/name` or `$name`).
 * Unpicked tokens stay as typed; with no mention form the text is unchanged.
 */
export function rewriteSkillMentions(text: string, picked: readonly string[], toForm: HarnessSkillMention | null): string {
  if (toForm === null) return text;
  return picked.reduce(
    (result, name) => result.replace(mentionTokenPattern(name), (_match, lead: string) => `${lead}${skillMentionInsert(name, toForm).trimEnd()}`),
    text,
  );
}
