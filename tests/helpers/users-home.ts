/**
 * PAN-7850: a second home in use beside the one of this test. Vitest runs in an other home (`OVERDECK_HOME` is a
 * folder of the worker), so with this the home of "the user" is in use too, and comes first. An issue is then
 * ours only when a project here owns it and the user's home does not register the same one.
 *
 * Each call has its own HOME, so nothing that was remembered about the last one counts.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** `projectsYaml` is the registry of the user's home. Returns the function that puts HOME back. */
export function usersHomeInUse(projectsYaml = 'projects: {}\n'): () => void {
  const before = process.env.HOME;
  const home = mkdtempSync(join(tmpdir(), 'users-home-'));
  mkdirSync(join(home, '.overdeck', 'logs'), { recursive: true });
  writeFileSync(join(home, '.overdeck', 'logs', 'dashboard.log'), '');
  writeFileSync(join(home, '.overdeck', 'projects.yaml'), projectsYaml);
  process.env.HOME = home;
  return () => {
    if (before === undefined) delete process.env.HOME;
    else process.env.HOME = before;
    rmSync(home, { recursive: true, force: true });
  };
}
