/** PAN-7684: what a person can change on several projects at once, and the filters they save on the page Projects. */

export type ProjectChange =
  | { kind: 'star' | 'unstar' | 'sleep' | 'wake' }
  | { kind: 'tag' | 'untag'; tag: string };

export const PROJECT_FILTER_CONDITIONS = ['needs-me', 'working', 'main-failing', 'new', 'starred', 'asleep'] as const;
export type ProjectFilterCondition = typeof PROJECT_FILTER_CONDITIONS[number];

export interface ProjectFilter {
  condition: ProjectFilterCondition | null;
  tags: string[];
  text: string;
}

export interface SavedProjectFilter extends ProjectFilter {
  id: string;
  name: string;
}

export const MAX_PROJECT_TAG_LENGTH = 40;
export const MAX_FILTER_NAME_LENGTH = 60;
export const MAX_SAVED_FILTERS = 50;
