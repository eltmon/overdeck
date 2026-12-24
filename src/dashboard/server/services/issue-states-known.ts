/**
 * Which projects' issue states were worked out since the start (PAN-7255).
 *
 * `IssueDataService.refreshDerivedStates` derives the states project by project
 * and keeps the old answer of a project that fails. Until a project had one
 * success, a missing `attention: 'needs-you'` proves nothing, so the readers of
 * "Needs you" say that it is not known yet. In memory only.
 */
const expected = new Set<string>();
const known = new Set<string>();

/** These projects have issues whose states are about to be derived. */
export function expectIssueStates(projectPaths: Iterable<string>): void { for (const path of projectPaths) expected.add(path); }
/** The project's states were derived, and their readers have them. */
export function noteIssueStatesKnown(projectPath: string): void { known.add(projectPath); }
export function resetIssueStatesKnownForTests(): void { expected.clear(); known.clear(); }

/** Keys of the registered projects whose issue states are still missing, sorted. */
export function projectsWithoutIssueStates(projects: ReadonlyArray<{ key: string; config: { path: string } }>): string[] {
  return projects.filter(({ config }) => expected.has(config.path) && !known.has(config.path)).map(({ key }) => key).sort();
}
