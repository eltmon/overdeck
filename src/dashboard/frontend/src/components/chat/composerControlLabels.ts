/**
 * PAN-6714 (D-8): label and type helpers shared by EffortPicker, SendModeMenu
 * and ComposerOverflowMenu. A leaf — it must never import ./EffortPicker or
 * ./SendModeMenu, because ComposerFooter.test.tsx mocks ../EffortPicker with
 * a factory that only exports EffortPicker and loadStoredEffort; a new named
 * import from ./EffortPicker in ComposerToolbar would be undefined there and
 * throw.
 */
import type { EffortLevel, HarnessSteerKind } from '@overdeck/contracts';
import { EFFORT_LEVELS } from '@overdeck/contracts';
import { currentPlatform } from '../../lib/shortcuts/keys';
import type { EffortChip } from './effortChip';

export const SHORT_LABELS: Record<EffortLevel, string> = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Max' };

export type DeliverAs = 'auto' | 'steer' | 'follow_up' | 'when_limit_resets';

/** PAN-4292 D1: what Steer means for Claude Code. */
export const CLAUDE_STEER_TOOLTIP = 'Steer: interrupt the current turn and send now (Claude Code Ctrl+Enter). Auto queues the message for the running turn.';

export interface SendMode {
  value: DeliverAs;
  label: string;
  short: string;
  description: string;
  keycap?: string;
  title?: string;
}

export function sendModes(steerKind: HarnessSteerKind, scheduleAvailable: boolean, newConversation: boolean): SendMode[] {
  const normally: SendMode = { value: 'auto', label: 'normally', short: 'normal', description: 'Delivered the usual way for this agent.' };
  const whenLimitResets: SendMode = { value: 'when_limit_resets', label: 'when the limit resets', short: 'at reset', description: 'Holds the message on the server until the usage limit resets.' };
  if (newConversation) return scheduleAvailable ? [normally, whenLimitResets] : [normally];
  const modes: SendMode[] = [
    normally,
    {
      value: 'steer',
      label: 'interrupt now',
      short: 'interrupt',
      description: 'Stops the current turn and sends now.',
      keycap: currentPlatform() === 'mac' ? '⌘ Enter' : 'Ctrl Enter',
      title: CLAUDE_STEER_TOOLTIP,
    },
  ];
  if (steerKind === 'control-channel') {
    modes.push({ value: 'follow_up', label: 'after this turn', short: 'after turn', description: 'Waits until the current turn ends.' });
  }
  if (scheduleAvailable) {
    modes.push(whenLimitResets);
  }
  return modes;
}

/**
 * PAN-6714 FR-6: the overflow menu's title names Thinking's value, on
 * EffortPicker's own selection and fallback rule. Null when the model
 * doesn't support effort (`availableLevels: []`), so the overflow title
 * leaves it out.
 */
export function effortButtonLabel(input: { value: EffortLevel; availableLevels?: readonly string[]; chip?: EffortChip | null; pending?: boolean }): string | null {
  const { value, availableLevels, chip = null, pending = false } = input;
  if (availableLevels !== undefined && availableLevels.length === 0) return null;
  if (pending) return 'Applying…';
  const levels = availableLevels && availableLevels.length > 0
    ? EFFORT_LEVELS.filter((id) => availableLevels.includes(id))
    : EFFORT_LEVELS;
  const selected =
    levels.find((id) => id === value)
    ?? levels.find((id) => id === 'medium')
    ?? levels[0]
    ?? 'medium';
  return `Thinking: ${SHORT_LABELS[chip ? chip.level : selected].toLowerCase()}`;
}

/** PAN-6714 FR-6: the overflow menu's title names Send's value, on SendModeMenu's own selection rule. */
export function sendModeButtonLabel(input: { value: DeliverAs; steerKind: HarnessSteerKind; scheduleAvailable?: boolean; newConversation?: boolean }): string {
  const { value, steerKind, scheduleAvailable = false, newConversation = false } = input;
  const modes = sendModes(steerKind, scheduleAvailable, newConversation);
  const selected = modes.find((mode) => mode.value === value) ?? modes[0]!;
  return `Send: ${selected.label}`;
}
