import { join } from 'node:path';

import { Effect } from 'effect';

import { jsonResponse } from '../../dashboard/server/http-helpers.js';
import { readWorkspacePlanSync } from '../xbrief/io.js';
import { requireIssueProjectPath } from '../issue-home.js';

export function buildChildStoriesFromRally(
  children: readonly { ref: string; title: string; status: string; description: string }[],
): Array<{ ref: string; title: string; status: string; description: string }> {
  return children.map((c) => ({
    ref: c.ref,
    title: c.title,
    status: c.status,
    description: c.description || '',
  }));
}

export function generateTasksForIssue(id: string) {
  return Effect.gen(function* () {
    const issueLower = id.toLowerCase();
    const workspacePath = join(requireIssueProjectPath(id), 'workspaces', `feature-${issueLower}`);
    const plan = readWorkspacePlanSync(workspacePath);
    if (!plan) {
      return jsonResponse(
        { success: false, error: `No xBRIEF spec found on main for ${id} — run planning first.` },
        { status: 409 },
      );
    }

    return jsonResponse({
      success: true,
      created: plan.plan.items.map((item) => item.id),
      count: plan.plan.items.length,
    });
  });
}
