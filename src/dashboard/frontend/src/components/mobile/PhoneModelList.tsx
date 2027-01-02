/** The models a conversation can go on with, by provider, in the sheet "Model" of the phone app (PAN-8567). */
import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check } from 'lucide-react';

import { installModelCatalogRefresh } from '../../lib/modelCatalogRead';
import type { Conversation } from '../CommandDeck/ConversationList';
import { shortHarness } from '../CommandDeck/conversationMeta';
import { useUnavailableModels } from '../Settings/useModelAccess';
import type { Harness, PickerModel } from '../shared/ModelPicker';
import { MOBILE_ROW_META_CLASS, MOBILE_ROW_TITLE_CLASS } from './brand';
import { harnessOf, phoneModelsQuery, phonePolicyQuery, switchableGroups, switchHarnessOf, type ModelChoice } from './phoneModels';
import { phoneListPhase, PhoneListState } from './PhonePrimitives';

/** What opened this view is gone, so the focus goes to its first line. */
export const focusOnMount: (element: HTMLElement | null) => void = (element) => element?.focus();

export interface PhoneModelListProps {
  conversation: Conversation;
  choice: Extract<ModelChoice, 'switch' | 'switch-live' | 'fresh' | 'handoff'>;
  /** A request runs: a tap does nothing. */
  busy: boolean;
  /** `harness`: the program the model needs, or the one a switch takes; undefined leaves it to the server. */
  onPick: (row: PickerModel, harness: Harness | undefined) => void;
}

export function PhoneModelList({ conversation, choice, busy, onPick }: PhoneModelListProps) {
  const client = useQueryClient();
  // A slow gateway answers after the first list. The phone app's own start does not listen for that.
  useEffect(() => installModelCatalogRefresh(client), [client]);
  const current = harnessOf(conversation);
  const unavailable = useUnavailableModels();
  const live = choice === 'switch-live';
  const switching = live || choice === 'switch';
  const models = useQuery(phoneModelsQuery);
  const ids = (models.data ?? []).flatMap((group) => group.models.map(({ id }) => id));
  const policy = useQuery({ ...phonePolicyQuery(ids), enabled: switching && ids.length > 0 });
  const decisions = policy.data ?? {};
  const groups = switching ? switchableGroups(models.data ?? [], current, decisions, live) : models.data ?? [];
  const read = switching && ids.length > 0 ? policy : models;
  const phase = phoneListPhase(read, groups.length);

  return (
    <section aria-label="Choose a model" className="flex flex-col gap-2">
      <h3 tabIndex={-1} ref={choice === 'handoff' ? focusOnMount : undefined} className="text-sm font-medium text-foreground outline-none">Choose a model</h3>
      {phase !== 'ready' ? (
        <PhoneListState
          phase={phase}
          loading="Loading the models…"
          empty={{ title: 'No model to choose from.', detail: live ? `${shortHarness(current)} can run no model of this machine.` : 'Set up a provider on the computer first.' }}
          error={{ title: 'Couldn’t load the models.', detail: 'If it stays like this, update Overdeck on the computer.' }}
          retry="Load the models again"
          retrying={read.isFetching}
          onRetry={() => void read.refetch()}
        />
      ) : groups.map((group) => (
        <section key={group.provider} aria-label={group.label} className="-mx-4">
          <h4 className="px-4 pt-2 text-xs text-muted-foreground">{group.label}</h4>
          <ul className="divide-y divide-border border-b border-border">
            {group.models.map((row) => {
              const harness = switching ? switchHarnessOf(row, current, decisions, live) ?? undefined : row.harness;
              const isCurrent = row.id === conversation.model && (harness ?? current) === current;
              // PAN-8570: why the saved key cannot run it. It takes the place of the detail line.
              const noAccess = unavailable[row.id];
              const detail = noAccess ?? [row.costDisplay, harness && harness !== current ? `Runs with ${shortHarness(harness)}` : null, isCurrent ? 'Used now' : null].filter(Boolean).join(' · ');
              // Only a hand-off does something with the same model.
              const off = busy || noAccess !== undefined || (isCurrent && choice !== 'handoff');
              return (
                <li key={`${row.id}:${row.harness ?? ''}`}>
                  <button
                    type="button"
                    aria-disabled={off}
                    aria-current={isCurrent || undefined}
                    onClick={() => {
                      if (!off) onPick(row, harness);
                    }}
                    className="phone-row flex min-h-14 w-full items-center gap-3 px-4 py-3 text-left active:bg-muted"
                  >
                    <span className="min-w-0 flex-1">
                      <span className={MOBILE_ROW_TITLE_CLASS}>{row.label}</span>
                      {detail && <span className={MOBILE_ROW_META_CLASS}>{detail}</span>}
                    </span>
                    {isCurrent && <Check className="h-5 w-5 shrink-0" aria-hidden />}
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </section>
  );
}
