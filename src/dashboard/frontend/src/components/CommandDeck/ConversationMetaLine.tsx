/**
 * ConversationMetaLine — line 2 of a flat conversation row (PAN-6564): a grid
 * of four fixed slots, ACTIVITY → DIFF → COST → TAIL. An empty slot renders an
 * empty span and keeps its track width, so the columns line up across rows.
 * Track widths and alignment come from the design brief
 * (docs/design/pan-6564-conversation-row.md, decisions 1–6 and 12).
 */

import type { ReactNode } from 'react';
import type { ConversationMetaSlots } from './conversationMeta';
import styles from './styles/command-deck.module.css';

export function ConversationMetaLine({ slots, tail }: { slots: ConversationMetaSlots; tail: ReactNode }) {
  // Times with digits are data (mono); "Needs you", "yesterday" are words (body face).
  const activityIsData = /\d/.test(slots.activity.text);
  return (
    <span className={styles.conversationMetaGrid} data-testid="conversation-meta-line" title={slots.title || undefined}>
      <span
        data-meta-slot="activity"
        className={`${styles.conversationMetaSlot} ${activityIsData ? styles.conversationMetaData : ''}`}
        title={slots.activity.title}
      >
        {slots.activity.text}
      </span>
      <span data-meta-slot="diff" className={`${styles.conversationMetaSlot} ${styles.conversationMetaData}`} title={slots.diff?.title}>
        {slots.diff?.text}
      </span>
      <span
        data-meta-slot="cost"
        className={`${styles.conversationMetaSlot} ${styles.conversationMetaData} ${styles.conversationMetaCost}`}
        title={slots.cost?.title}
      >
        {slots.cost?.text}
      </span>
      <span data-meta-slot="tail" className={styles.conversationMetaTail}>
        {tail}
      </span>
    </span>
  );
}
