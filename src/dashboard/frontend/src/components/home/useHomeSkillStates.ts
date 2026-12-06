/**
 * PAN-6034 (WI-17, FR-11): every skill in Home's scope with its on/off state,
 * disabled ones included (the menus list only enabled skills). Fetched only
 * while a picked skill is in the text; the turned-off warning is its only user.
 */
import { useQuery } from '@tanstack/react-query';

export interface HomeSkillState {
  name: string;
  enabled: boolean;
}

export const HOME_SKILL_STATES_KEY = 'home-skill-states';

export function useHomeSkillStates(projectKey: string | undefined, enabled: boolean): readonly HomeSkillState[] | undefined {
  const query = useQuery({
    queryKey: [HOME_SKILL_STATES_KEY, projectKey ?? 'global'],
    queryFn: async (): Promise<HomeSkillState[]> => {
      const search = projectKey ? `?${new URLSearchParams({ project: projectKey }).toString()}` : '';
      const res = await fetch(`/api/skills/overrides${search}`);
      if (!res.ok) throw new Error(`GET /api/skills/overrides failed: ${res.status}`);
      const body = await res.json() as { skills?: HomeSkillState[] };
      return (body.skills ?? []).map((skill) => ({ name: skill.name, enabled: skill.enabled }));
    },
    enabled,
    retry: false,
  });
  return query.data;
}
