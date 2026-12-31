/**
 * Which commits landed on a branch (PAN-7629). Pure: the caller runs
 * `git log` with {@link landedLogArgs} and hands the output to
 * {@link landedCommits}, so each reader keeps its own runner and memo.
 *
 * `--first-parent` alone is wrong: when someone merges the default branch into
 * another branch and pushes that branch as the default branch (a
 * "back-merge"), the real main line is the second parent and every earlier
 * landing disappears. No `--first-parent` at all is wrong too: it lists the
 * inner commits of every pull request merged with a merge commit. So the walk
 * follows the first parent, and all parents only at a back-merge. A back-merge
 * is known by its subject; an unknown wording can lose commits, never invent
 * them.
 */

export interface LandedCommit {
  sha: string;
  committedAt: string;
  subject: string;
}

const SEP = '\x1f';

export function landedLogArgs(ref: string, sinceIso: string): string[] {
  return ['log', ref, `--since=${sinceIso}`, '--format=%H%x1f%P%x1f%cI%x1f%s', '--'];
}

/** The commits of that log which landed on `branch`, in log order (newest first). */
export function landedCommits(log: string, branch: string): LandedCommit[] {
  const rows = new Map<string, LandedCommit & { parents: string[] }>();
  for (const line of log.split('\n')) {
    const fields = line.split(SEP);
    if (fields.length < 4) continue;
    const [sha = '', parents = '', committedAt = '', ...subject] = fields;
    rows.set(sha, { sha, committedAt, subject: subject.join(SEP), parents: parents.split(' ').filter(Boolean) });
  }

  const name = branch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const backMerge = new RegExp(`\\bmerge (?:remote-tracking )?(?:branch )?'?(?:origin/)?${name}(?:'|$| of | into )`, 'i');

  // The first row is the tip. A parent that has no row is older than the window.
  // An explicit stack: a 90-day log has more than 5000 commits.
  const landed = new Set<string>();
  const stack = [...rows.keys()].slice(0, 1);
  while (stack.length > 0) {
    const row = rows.get(stack.pop()!);
    if (!row || landed.has(row.sha)) continue;
    landed.add(row.sha);
    const followAll = row.parents.length > 1 && backMerge.test(row.subject);
    stack.push(...(followAll ? row.parents : row.parents.slice(0, 1)));
  }

  return [...rows.values()]
    .filter((row) => landed.has(row.sha))
    .map(({ sha, committedAt, subject }) => ({ sha, committedAt, subject }));
}
