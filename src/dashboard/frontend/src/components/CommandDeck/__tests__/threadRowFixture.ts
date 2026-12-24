/**
 * PAN-7110 WI-7: builds the ThreadRow a row test draws, from the row props
 * those tests used before the thread layout (variant, latest, parentLabel,
 * orphanOf, flattenedFrom, criticOf). Test-only.
 */
import type { Conversation } from '../conversation-types';
import type { ThreadRow } from '../conversation-thread';

export interface LegacyRowProps {
  variant?: 'flat' | 'nested' | 'successor';
  latest?: boolean;
  parentLabel?: string;
  orphanOf?: number | null;
  flattenedFrom?: number | null;
  criticOf?: number | null;
}

export function threadRowOf(conv: Conversation, props: LegacyRowProps & Partial<ThreadRow<Conversation>> = {}): ThreadRow<Conversation> {
  const { variant = 'flat', latest = false, parentLabel, orphanOf = null, flattenedFrom = null, criticOf: _criticOf, ...overrides } = props;
  const nested = variant !== 'flat';
  const isLane = Boolean(conv.laneKey || conv.criticOfConversationId);
  const parentId = conv.parentConversationId ?? flattenedFrom ?? orphanOf ?? null;
  return {
    key: `conv-${conv.id}`,
    kind: nested && isLane ? 'lane' : 'member',
    conv,
    level: nested ? 2 : 1,
    indent: nested && isLane ? 1 : 0,
    expanded: null,
    inThread: false,
    latest,
    lineUp: nested && !isLane,
    lineDown: false,
    spine: false,
    barEnd: nested && isLane,
    familyStart: !nested,
    familyEnd: true,
    lead: !isLane && parentId !== null ? 'continued' : 'none',
    parentId,
    parentName: conv.parentConversationName ?? null,
    parentTitle: parentLabel ?? null,
    summary: '',
    archivedCount: 0,
    unreadInside: false,
    ...overrides,
  };
}

/** A conversation row by its name (`data-conversation-name`); throws like getByTitle when it is missing. */
export function rowByName(name: string): HTMLElement {
  const row = queryRowByName(name);
  if (!row) throw new Error(`No conversation row named ${name}`);
  return row;
}

export function queryRowByName(name: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-conversation-name="${CSS.escape(name)}"]`);
}

export function allRowsByName(name: string): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(`[data-conversation-name="${CSS.escape(name)}"]`)];
}
