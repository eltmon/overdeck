/**
 * ConversationProviderTag — the harness glyph and model name at the right end
 * of a conversation row's title line (PAN-6564). Every row shows it, Claude
 * Code included, so the harness and model are never hidden in a tooltip.
 *
 * The glyph is monochrome: it inherits the tag's muted `currentColor` and never
 * takes a brand colour (one coloured signal per row; design brief decision 8).
 * An unknown harness id falls back to a generic chip glyph. The tag is
 * information, not a control, so it takes no focus stop (decision 10).
 */

import { Cpu } from 'lucide-react';
import { HARNESS_BRANDS } from '../shared/branding';
import type { Harness } from '../Settings/types';
import { conversationModelLabel } from './modelLabels';
import { shortHarness } from './conversationMeta';
import styles from './styles/command-deck.module.css';

export function providerTagTitle(harness: string, model: string | null | undefined): string {
  const label = conversationModelLabel(model);
  const modelPart = label && model ? `Model ${label} (${model})` : 'Model not recorded';
  return `Harness ${shortHarness(harness)} · ${modelPart}`;
}

export function ConversationProviderTag({ harness, model, variant = 'flat', tight = false }: {
  harness: string | null | undefined;
  model: string | null | undefined;
  variant?: 'flat' | 'nested';
  /** The row also shows the project mark: cap the label tighter so the title keeps 96px. */
  tight?: boolean;
}) {
  // A row with no recorded harness ran the default harness.
  const harnessId = harness ?? 'claude-code';
  const Icon = HARNESS_BRANDS[harnessId as Harness]?.Icon ?? Cpu;
  const size = variant === 'nested' ? 10 : 11;
  return (
    <span
      className={styles.conversationProviderTag}
      data-testid="conversation-provider-tag"
      title={providerTagTitle(harnessId, model)}
    >
      <Icon width={size} height={size} aria-hidden="true" data-testid="conversation-provider-glyph" />
      {/* Screen readers hear "Harness Codex, GPT-5.5" (decision 11). */}
      <span className="sr-only">{`Harness ${shortHarness(harnessId)}, `}</span>
      <span className={`${styles.conversationProviderModel} ${tight ? styles.conversationProviderModelTight : ''}`}>{conversationModelLabel(model) ?? '—'}</span>
    </span>
  );
}
