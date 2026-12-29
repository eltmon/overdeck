/**
 * What a dashboard's home may use and which projects it only looks at, in words (PAN-7850). The start log, the
 * notice and `pan doctor` say it with these. Names of variables and paths only: no value of a variable, ever.
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getCanonicalOverdeckHome } from './paths.js';
import { listProjectsSync } from './projects.js';
import { displayPath } from './projects/path-containment.js';
import { projectResponsibility } from './projects/responsible.js';
import { hasGlabToken, SHELL_LEFT_OUT, TRACKER_VARIABLES, userAccess, type UserAccessSource } from './user-access.js';

/** What the user has and this home does not take: the name for `user_access`, and what it stands for. */
function leftOut(env: NodeJS.ProcessEnv): Array<readonly [UserAccessSource, string]> {
  const { takes } = userAccess();
  const envFile = join(homedir(), '.overdeck.env');
  const app = join(getCanonicalOverdeckHome(), 'github-app');
  const config = env.XDG_CONFIG_HOME || join(homedir(), '.config');
  const variables = (env[SHELL_LEFT_OUT] ?? '').split(',').filter((name) => TRACKER_VARIABLES.includes(name));
  const glabDirs = [join(config, 'glab-cli'), join(homedir(), 'Library', 'Application Support', 'glab-cli')];
  const all: Array<readonly [UserAccessSource, string, boolean]> = [
    ['env-file', displayPath(envFile), existsSync(envFile)],
    ['shell', variables.join(', '), variables.length > 0],
    ['github-app', displayPath(app), existsSync(join(app, 'app-id'))],
    ['gh', 'your sign-in of gh', existsSync(join(config, 'gh', 'hosts.yml'))],
    ['glab', 'your sign-in of glab', glabDirs.some((dir) => hasGlabToken(join(dir, 'config.yml')))],
  ];
  return all.flatMap(([source, what, exists]) => (exists && !takes.has(source) ? [[source, what] as const] : []));
}

export interface AccessReport {
  readonly message: string;
  /** How to take what is left out; null when nothing is, or when `user_access` already answers it. */
  readonly question: string | null;
}

export function accessReport(env: NodeJS.ProcessEnv = process.env): AccessReport {
  const { home, isUsersHome, isAnswered, takes, unknownNames, envFile } = userAccess();
  if (isUsersHome) return { message: 'reads ~/.overdeck.env', question: null };
  const config = displayPath(join(home, 'config.yaml'));
  const missing = leftOut(env);
  const message = [
    `this home reads ${displayPath(envFile)} (${existsSync(envFile) ? 'found' : 'not there'}).`,
    ...(takes.size > 0 ? [`Taken from the user: ${[...takes].join(', ')}.`] : []),
    ...(missing.length > 0 ? [`Not taken from the user: ${missing.map(([source, what]) => `${source} (${what})`).join(', ')}. To take one, add it to user_access in ${config}.`] : []),
    ...(unknownNames.length > 0 ? [`user_access has ${unknownNames.length} name(s) that Overdeck does not know.`] : []),
  ].join(' ');
  const question = isAnswered || missing.length === 0
    ? null
    : `To take all of it, add this line to ${config}: user_access: [${missing.map(([source]) => source).join(', ')}]. To take nothing, add: user_access: []`;
  return { message, question };
}

/** One reason per registered project that another dashboard is responsible for. */
export function projectsNotOurs(): string[] {
  if (userAccess().isUsersHome) return [];
  return listProjectsSync().flatMap(({ key }) => {
    const answer = projectResponsibility(key);
    return answer.ours ? [] : [answer.reason];
  });
}
