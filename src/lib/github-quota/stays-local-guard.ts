/**
 * PAN-8021: the last guard in front of GitHub for a repository that only projects with
 * `push_policy: never` name. Its pull requests, checks, commits and Actions are the remote, and nothing
 * asks for them. Its tickets are the tracker, so `gh issue`, `gh label` and the REST paths under
 * `issues`, `labels` and `milestones` pass.
 */
import { folderStaysLocal, staysLocalRepository } from '../projects/stays-local.js';
import { ghApiEndpoint } from './family.js';

const refusal = (what: string): string =>
  `push_policy is never for ${what}: this project stays on this computer, so Overdeck asks its forge for nothing but tickets.`;

/** The parts of the REST API that are the tracker, not the remote. */
const TICKET_PATH = /^(?:issues|labels|milestones)(?:\/|$)/;

/** Throws when a REST path asks for the remote of a stays-local repository. */
export function assertRestPathMayLeave(path: string): void {
  const [, owner, name, rest = ''] = /^(?:https?:\/\/[^/]+)?\/?repos\/([^/?#]+)\/([^/?#]+)\/?([^?#]*)/i.exec(path) ?? [];
  if (!owner || TICKET_PATH.test(rest)) return;
  if (staysLocalRepository(`${owner}/${name}`)) throw new Error(refusal(`${owner}/${name}`));
}

/** What a GraphQL query selects of a repository when it reads the remote, not tickets. */
const REMOTE_SELECTION = /\b(?:pullRequests?|object|refs?|defaultBranchRef)\s*[({]/;

function optionValues(args: readonly string[], ...names: string[]): string[] {
  return args.flatMap((arg, index) => {
    if (names.includes(arg)) return args[index + 1] === undefined ? [] : [args[index + 1]!];
    const name = names.find((option) => option.startsWith('--') && arg.startsWith(`${option}=`));
    return name ? [arg.slice(name.length + 1)] : [];
  });
}

/** The repositories a GraphQL request names, in its text or its `owner` and `name` (or `repo`) fields. */
function graphqlRepositories(fields: readonly string[], query: string): string[] {
  const field = (...names: string[]) => fields.find((entry) => names.some((name) => entry.startsWith(`${name}=`)))?.replace(/^[^=]*=/, '');
  const [owner, name] = [field('owner'), field('name', 'repo')];
  const written = [...query.matchAll(/repository\(\s*owner:\s*"([^"]+)"\s*,\s*name:\s*"([^"]+)"/g)].map((match) => `${match[1]}/${match[2]}`);
  return [...written, ...(owner && name ? [`${owner}/${name}`] : [])];
}

/** The commands that work on a repository, and find it by the folder when nothing names it. */
const REPOSITORY_COMMANDS = new Set(['pr', 'run', 'workflow', 'release', 'repo', 'cache', 'secret', 'variable', 'ruleset', 'browse']);

/** Throws when `gh <args>`, run in `folder`, asks for the remote of a stays-local repository. */
export function assertGhMayLeave(args: readonly string[], folder: string): void {
  const [command = ''] = args;
  if (command === 'api') {
    const endpoint = ghApiEndpoint(args) ?? '';
    if (endpoint === 'graphql') {
      const fields = optionValues(args, '-f', '--raw-field', '-F', '--field');
      const query = fields.find((entry) => entry.startsWith('query=')) ?? '';
      const local = REMOTE_SELECTION.test(query) ? graphqlRepositories(fields, query).find(staysLocalRepository) : undefined;
      if (local) throw new Error(refusal(local));
      return;
    }
    const byFolder = /^\/?repos\/(?:\{owner\}|:owner)\/(?:\{repo\}|:repo)\/?(.*)$/.exec(endpoint);
    if (byFolder && !TICKET_PATH.test(byFolder[1]!) && folderStaysLocal(folder)) throw new Error(refusal(folder));
    assertRestPathMayLeave(endpoint);
    return;
  }
  if (!REPOSITORY_COMMANDS.has(command)) return;
  // `gh pr view <link>`: any later link can be the text of an option.
  const link = /^https?:\/\/[^/]+\/([^/]+\/[^/?#]+)/i.exec(args[2] ?? '')?.[1];
  const plain = command === 'repo' ? args.slice(2).find((arg) => /^[\w.-]+\/[\w.-]+$/.test(arg)) : undefined;
  const named = optionValues(args, '--repo', '-R')[0] ?? link ?? plain;
  // `[HOST/]OWNER/REPO`, or a link.
  const slug = named?.replace(/\.git$/, '').split('/').slice(-2).join('/');
  if (slug ? staysLocalRepository(slug) : folderStaysLocal(folder)) throw new Error(refusal(slug ?? folder));
}
