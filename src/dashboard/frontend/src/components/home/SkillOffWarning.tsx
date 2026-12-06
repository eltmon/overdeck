/**
 * PAN-6034 (WI-19, FR-11): a picked skill that is turned off in Home's scope
 * reaches the agent as plain text. The warning names the first such skill and
 * offers to turn it on: for a project, in place; with no project, on the
 * Skills page. A skill missing from the list shows no warning.
 */
import { AlertTriangle } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { HarnessSkillMention } from '@overdeck/contracts';
import { dashboardMutationJsonHeaders } from '../../lib/wsTransport';
import { skillMentionInsert } from '../chat/composerTriggers';
import { HOME_SKILL_STATES_KEY, type HomeSkillState } from './useHomeSkillStates';

export interface SkillOffWarningProps {
  /** Picked skills still in the text. */
  skills: readonly string[];
  states: readonly HomeSkillState[] | undefined;
  projectKey: string | undefined;
  /** The project chip's label; the key when absent. */
  projectLabel?: string;
  form: HarnessSkillMention | null;
}

export function SkillOffWarning({ skills, states, projectKey, projectLabel, form }: SkillOffWarningProps) {
  const queryClient = useQueryClient();
  const off = skills.find((name) => states?.some((state) => state.name === name && !state.enabled));
  if (!off) return null;

  const written = form ? skillMentionInsert(off, form).trimEnd() : off;
  const where = projectKey ? `in ${projectLabel ?? projectKey}` : 'everywhere';
  const turnOn = async () => {
    const headers = await dashboardMutationJsonHeaders().catch(() => null);
    const res = headers && await fetch('/api/skills/overrides', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ level: 'project', skill: off, enabled: true, projectKey }),
    }).catch(() => null);
    if (!res?.ok) {
      toast.error(`Could not turn on ${written}${res ? ` (${res.status})` : ''}`);
      return;
    }
    await queryClient.invalidateQueries({ queryKey: [HOME_SKILL_STATES_KEY] });
  };

  return (
    <p className="mt-1.5 flex items-start gap-1.5 px-1 text-xs text-muted-foreground" data-testid="home-skill-off-warning">
      <AlertTriangle size={14} className="mt-px shrink-0 text-state-needs-you" aria-hidden="true" />
      <span>
        {written} is turned off {where}, so the agent gets it as plain text.{' '}
        {projectKey ? (
          <button type="button" className="text-primary hover:underline" onClick={() => void turnOn()}>Turn it on</button>
        ) : (
          <a href="/skills" className="text-primary hover:underline">Turn it on</a>
        )}
      </span>
    </p>
  );
}
