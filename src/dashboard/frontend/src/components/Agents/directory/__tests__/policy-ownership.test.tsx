/** PAN-8209 WI-3: the ownership table on the Agents page and the text for the agents, from the real table of a policy. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { DelegationTarget, FleetPolicyProblem, FleetPolicyView } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { compilePolicy, type PolicyTarget } from '../../../../../../../lib/fleet/policy-compile';
import type { LoadedPolicy, PolicyVersion } from '../../../../../../../lib/fleet/policy-load';
import { matchPolicyOf } from '../../../../../../../lib/fleet/policy-apply';
import { policyMarkdown, policyTable } from '../../../../../../../lib/fleet/policy-table';
import { resolveMatch } from '../../../../../../../lib/fleet/match-resolve';
import { OwnershipPolicy } from '../policy-ownership';
import { TARGETS_KEY } from '../tags-data';

const FILE = '/home/ed/.overdeck/context/fleet.yaml';
const POLICY = `version: 1
routes:
  review: { requires: [code-review], prefer: [a2a/gw.example/reviewer], tie_break: [fast] }
  "phone test": { requires: [mobile-qa], forbid: [role:worker] }
house_rules:
  billing: Do not change the billing service.
`;
const target = (id: string, tags: string[], more: Partial<PolicyTarget> = {}): PolicyTarget => ({ id, kind: 'a2a', name: id.replace('a2a/', ''), hostLabel: 'gw.example', tags, takesWork: true, ...more });
const WORKER = target('env-1/role:worker', ['code-review', 'mobile-qa'], { kind: 'role', name: 'worker', hostLabel: 'laptop' });
const start = (): PolicyTarget[] => [WORKER, target('a2a/gw.example/reviewer', ['code-review']), target('a2a/gw.example/second', ['code-review', 'fast']), target('a2a/gw.example/writer', [])];

let text: string;
let targets: PolicyTarget[];
let sees: (target: PolicyTarget) => boolean;
let refuse: number | 'offline' | null;
let asked: string[];
let lastValid: PolicyVersion | null;

/** What the server does with one look at the files and the directory. */
function look(): { loaded: LoadedPolicy; view: FleetPolicyView; markdown: string } {
  const compiled = compilePolicy({ operator: { file: FILE, text }, project: null }, targets);
  const loaded: LoadedPolicy = { ...compiled, scope: { projectKey: null, projectPath: null }, history: { projectKey: null, projectPath: null }, revision: 4, checked: true };
  const table = policyTable(loaded, targets, sees, () => lastValid);
  const mine = sees(targets[1]!);
  const problems: readonly FleetPolicyProblem[] | null = mine ? compiled.problems : null;
  return {
    loaded, markdown: policyMarkdown(table),
    view: { ...table, projectKey: null, projects: mine ? [{ key: 'shop', name: 'Shop' }] : [], problems, files: mine ? { operator: FILE, project: null } : null },
  };
}

beforeEach(() => {
  window.history.replaceState(null, '', '/agents?view=policy');
  [text, targets, sees, refuse, asked, lastValid] = [POLICY, start(), () => true, null, [], null];
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    asked.push(input);
    if (refuse === 'offline') throw new TypeError('Failed to fetch');
    return refuse === null ? Response.json(look().view) : Response.json({ error: 'gw.example/reviewer' }, { status: refuse });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function show() {
  const client = new QueryClient();
  render(<QueryClientProvider client={client}><OwnershipPolicy /></QueryClientProvider>);
  return client;
}
const row = async (task: string) => {
  const table = await screen.findByRole('table', { name: 'Who gets which work' });
  const line = within(table).getAllByRole('row').find((one) => within(one).queryByRole('rowheader')?.textContent?.startsWith(task))!;
  return within(line).getAllByRole('cell').map((cell) => cell.lastElementChild!.textContent);
};

describe('ownership.ac1: the page and the text come from one look', () => {
  it('shows what each kind of work needs, who gets it and who follows', async () => {
    show();
    expect(await row('review')).toEqual(['code-review', 'gw.example/reviewer', 'gw.example/secondworker on laptop']);
    expect(await row('phone-test')).toEqual(['mobile-qa', 'Nobody has these tags', 'NoneNever: worker on laptop']);
    expect(within(screen.getByRole('region', { name: 'In no route' })).getByText('gw.example/writer')).toBeInTheDocument();
    expect(screen.getByText('Do not change the billing service.')).toHaveTextContent('From the operator, not for external agents');
    expect(look().markdown).toContain('| review | code-review | `a2a/gw.example/reviewer` | `a2a/gw.example/second`, `worker` |');
  });

  it('follows a change of the tags in both, and says the same again without a change', async () => {
    const client = show();
    expect((await row('review'))[1]).toBe('gw.example/reviewer');
    const before = look().markdown;
    expect(look().markdown).toBe(before);
    targets = targets.map((one) => (one.id.endsWith('/writer') ? { ...one, tags: ['mobile-qa'] } : one));
    await client.invalidateQueries({ queryKey: [TARGETS_KEY] });
    await waitFor(async () => expect(await row('phone-test')).toEqual(['mobile-qa', 'gw.example/writer', 'NoneNever: worker on laptop']));
    expect(screen.queryByRole('region', { name: 'In no route' })).toBeNull();
    expect(look().markdown).not.toBe(before);
    expect(look().markdown).toContain('| phone-test | mobile-qa | `a2a/gw.example/writer` | none |');
  });

  it('names the agent that the matcher chooses, also with the first one gone', () => {
    for (const gone of [[], ['a2a/gw.example/reviewer'], ['a2a/gw.example/reviewer', 'a2a/gw.example/second']]) {
      const left = targets.filter(({ id }) => !gone.includes(id));
      const { loaded } = look();
      const visible = left.map(({ tags, takesWork, ...one }) => ({ ...one, selectable: takesWork, unavailable: null, tags: tags.map((tag) => ({ tag, origins: [] })) }) as unknown as DelegationTarget);
      const chosen = resolveMatch({ tags: ['code-review'], taskType: 'review' }, visible, matchPolicyOf(loaded.routes, 4, left));
      expect(policyTable(loaded, left, () => true).rows.find(({ task }) => task === 'review')!.specialist!.id).toBe(chosen.target!.id);
    }
  });

  it('says which kind is blocked, and where the operator corrects it', async () => {
    const { routes, rules } = look().loaded;
    lastValid = { revision: 3, checkedAt: '2026-12-31T00:00:00.000Z', policy: { routes, rules } };
    text = POLICY.replace('[mobile-qa]', '[holograms]');
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent('The policy has an error. Work of a blocked kind does not start. It is shown as in version 3, the last valid one, if it was there.');
    expect((await row('phone-test'))[0]).toBe('mobile-qa');
    expect(within(screen.getByRole('region', { name: 'To correct' })).getByText(/No agent has the tag "holograms"/)).toHaveTextContent(`${FILE}:4:30`);
    expect(screen.getByRole('rowheader', { name: /phone-test/ })).toHaveTextContent('Blocked by an error');
    expect(screen.getByRole('rowheader', { name: /review/ })).not.toHaveTextContent('Blocked');
    expect(look().markdown).toContain('| phone-test (blocked by an error) |');
  });
});

describe('ownership.ac2: a reader learns nothing about an agent that is hidden from them', () => {
  it('has a restricted entry on the page and in the text', async () => {
    sees = ({ kind }) => kind === 'role';
    show();
    expect(await row('review')).toEqual(['code-review', 'Restricted', 'Restrictedworker on laptop']);
    const { view, markdown } = look();
    for (const said of [document.body.textContent!, JSON.stringify(view), markdown]) {
      expect(said).not.toContain('gw.example');
      expect(said).not.toContain(FILE);
    }
    expect(markdown).toContain('| review | code-review | an agent that `list_agents` shows');
    expect(screen.queryByLabelText('Policy of')).toBeNull();
  });

  it('writes no credential into the text', () => {
    const key = ['sk', 'ant', 'api03', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0'].join('-');
    text = `${POLICY}  login: Sign in with ${key}\n`;
    const { view, markdown } = look();
    expect(view.problems!.map(({ code }) => code)).toContain('credential');
    expect(JSON.stringify([view, markdown])).not.toContain('A1b2C3d4');
  });
});

describe('the other states of the page', () => {
  it('reads the policy of a chosen project and keeps the choice in the address', async () => {
    show();
    fireEvent.change(await screen.findByLabelText('Policy of'), { target: { value: 'shop' } });
    await waitFor(() => expect(asked.at(-1)).toBe('/api/agent-directory/policy?projectKey=shop'));
    expect(window.location.search).toBe('?view=policy&policyOf=shop');
  });

  it('says that it could not load, and tries again', async () => {
    refuse = 'offline';
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent('The policy could not be loaded.');
    refuse = null;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await row('review')).toHaveLength(3);
  });

  it('is private without a name', async () => {
    refuse = 403;
    show();
    expect(await screen.findByText('The policy is private. Ask the person who runs this Overdeck.')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('gw.example');
  });
});
