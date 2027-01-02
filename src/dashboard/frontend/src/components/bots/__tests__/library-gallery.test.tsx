/** PAN-8199: the ready-made jobs, taking over a bot and where a bot comes from, against a small in-memory server. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedBotEntry, ManagedBotImportPart, ManagedBotImportPreview, ManagedBotImports, ManagedBotJobEntry, ManagedBotJobPreview, ManagedBotJobUpdate, ManagedBotSpecialistReport } from '@overdeck/contracts';

vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })) }));

import { DialogProvider } from '../../DialogProvider';
import { useChatDrafts } from '../surfaces-drafts';
import { GalleryManagedBotLibrary } from '../library-gallery';
import { FIRST_ASK } from '../library-job';

const AT = '2026-12-31T12:00:00.000Z';
const ENTRY: ManagedBotJobEntry = {
  id: 'ci-doctor', version: 1, kind: 'specialist', title: 'CI Doctor', role: 'operations', avatar: 'shield', purpose: 'Finds failed checks and says what broke.', isAcross: false, skills: [],
  questions: [{ id: 'shaky', ask: 'Which checks fail without a reason?', example: 'The calendar test.', kind: 'text', required: false }], sources: ['Records of Overdeck', 'GitHub or GitLab'], when: 'every hour', inSteps: false,
};
const REVIEW: ManagedBotJobEntry = { ...ENTRY, id: 'pull-request-review', kind: 'starter', title: 'Pull request review', role: 'code', purpose: 'Reads each new pull request.', sources: ['Files of the project', 'GitHub or GitLab'], questions: [{ id: 'people', ask: 'Whose pull requests?', example: 'ada-example', kind: 'people', required: true }], inSteps: true };
const MAIL: ManagedBotJobEntry = { ...ENTRY, id: 'mail-triage', kind: 'starter', title: 'Mail triage', role: 'day', purpose: 'Shows which mail needs an answer.', sources: ['Gmail'], questions: [] };
const previewOf = (job: ManagedBotJobEntry, over: Partial<ManagedBotJobPreview> = {}): ManagedBotJobPreview => ({
  job, bot: { name: job.title, handle: job.id, runtime: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' }, host: 'Desk' }, chosen: ['site'], projects: ['site'], missing: [], problems: [],
  sources: [
    { name: 'Records of Overdeck', reads: 'the state of the checks', required: true, state: 'ready', says: 'Overdeck has these records itself.', fix: null, link: null },
    { name: 'GitHub or GitLab', reads: 'the logs of a check', required: false, state: 'missing', says: 'GitHub or GitLab is not connected for site.', fix: 'After you have made the bot: connect it under Accounts.', link: null },
  ],
  skills: [], instructions: 'You find out why checks fail.\nSee https://example.com/handbook', rule: { name: 'Look for failed checks', task: 'Look which checks fail now.', when: 'every hour', actions: ['suggest items'] },
  first: { example: 'Main is red since commit 3f9c2ab.', evidence: [{ title: 'example/site#9 Change the header', says: 'Failed: test at commit 4f1c2ab.', url: 'https://github.com/example/site/pull/9' }], isPartial: false },
  cost: { runsPerMonth: 720, usdPerRun: 0.01, price: { input: 1, output: 5 } }, playbook: null, ...over,
});
const bot = (over: Partial<ManagedBotEntry> = {}) => ({
  kind: 'managed', id: 'mb_new', qualifiedId: 'env/mb_new', name: 'CI Doctor', handle: 'ci-doctor', purpose: '', avatar: 'shield', status: 'active', hostId: 'env', hostLabel: 'Desk', availability: 'available', inFlight: 0,
  runtime: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' }, projects: ['site'], skills: [], revision: 1, ...over,
}) as unknown as ManagedBotEntry;

const part = (key: string, kind: ManagedBotImportPart['kind'], text: string, over: Partial<ManagedBotImportPart> = {}): ManagedBotImportPart => ({ key, kind, title: key, from: `${key}.md`, text, now: null, state: 'new', says: null, ...over });
const IMPORT: ManagedBotImportPreview = {
  source: 'openclaw', from: '~/old-bot', agents: [], agent: null, bot: { name: 'Ops', purpose: '', avatar: 'bot' }, into: null, earlier: null, projects: ['site', 'shop'], fingerprint: 'f', digest: 'digest-1',
  parts: [
    part('instructions', 'instructions', 'You are Ops. Read https://example.com/now and [this](https://example.com/that).\u202e'), part('Friday', 'note', 'We release on Friday.'),
    part('deploy-check', 'skill', 'Say whether the deploy worked.', { says: 'The bot does not get it yet.' }), part('Every morning', 'rule', 'Say what happened at night.', { says: 'It was switched on there. Here it is a draft.' }),
  ],
  skipped: [{ what: 'auth-profiles.json', why: 'It holds sign-ins. Connect the accounts again in Overdeck.' }, { what: 'Skill voice-call', why: 'It brings a program, and an import takes only text.' }],
};

let posts: { path: string; body: any }[];
let bots: ManagedBotEntry[];
let previews: Record<string, ManagedBotJobPreview>;
let imported: ManagedBotImportPreview;
let imports: ManagedBotImports | null;
let update: ManagedBotJobUpdate | null;
let report: ManagedBotSpecialistReport | null;
/** An answer in place of the usual one. */
let instead: (path: string, method: string) => Response | Error | null;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
async function server(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const { pathname } = new URL(String(input), 'http://localhost');
  const method = init?.method ?? 'GET';
  const body = init?.body ? JSON.parse(String(init.body)) : null;
  const isPreview = pathname.endsWith('/preview');
  // An empty body only asks how the bot stands to its job.
  if (method === 'POST' && Object.keys(body).length > 0 && !(isPreview && pathname.includes('/library/'))) posts.push({ path: pathname, body });
  const other = instead(pathname, method);
  if (other instanceof Error) throw other;
  if (other) return other;
  const part = pathname.replace('/api/managed-bots', '');
  if (part === '') return json({ bots, mayManage: true });
  if (part === '/library') return json({ jobs: [ENTRY, REVIEW, MAIL], bots: [] });
  const job = /^\/library\/([^/]+)\/(preview|create)$/.exec(part);
  if (job?.[2] === 'preview') return json(previews[job[1]!]);
  if (job) return json({ bot: bot({ name: body.name ?? 'CI Doctor', projects: body.projects }), ruleId: 'mbr_1', problems: [], replayed: false }, 201);
  if (part === '/imports/preview') return json(imported);
  if (part === '/imports') return json({ importId: 'mbm_1', bot: bot({ id: 'mb_ops', name: body.name }), isNew: true, saved: body.take.length, waitingSkills: body.take.includes('deploy-check') ? ['deploy-check'] : [], drafts: body.take.includes('Every morning') ? 1 : 0, replayed: false }, 201);
  if (part === '/imports/mbm_1/undo') return json({ kept: ['Friday'], archived: false });
  if (part === '/mb_new/library') return update ? json(update) : json({ code: 'not-from-a-job', error: 'This bot was not made from a job.' }, 404);
  if (part === '/mb_new/specialist') return method === 'GET' ? json(report) : json({ work: { route: 'chat' } }, 201);
  if (part === '/mb_new/imports') return imports ? json(imports) : json({ code: 'unknown-bot', error: 'There is no such bot on this computer.' }, 404);
  if (part === '/mb_new/imported-skills') return json(imports);
  if (part === '/mb_new/export') return json({ file: 'ci-doctor.overdeck-bot.json', portable: { format: 'overdeck-bot', instructions: 'Say why.' }, leftOut: [{ what: 'Chats', why: 'Records of chats stay here.' }] });
  return json({ error: `no route ${pathname}` }, 404);
}

const show = (address: string) => {
  window.history.replaceState({}, '', address);
  return render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><DialogProvider><GalleryManagedBotLibrary /></DialogProvider></QueryClientProvider>);
};
const isChecked = (name: RegExp | string) => (screen.getByRole('checkbox', { name }) as HTMLInputElement).checked;

beforeEach(() => {
  [posts, bots, imported, imports, update, report] = [[], [], IMPORT, { imports: [], skills: [] }, null, null];
  previews = { 'ci-doctor': previewOf(ENTRY), 'pull-request-review': previewOf(REVIEW, { chosen: [], projects: ['site', 'shop'], missing: ['projects', 'people'] }) };
  instead = () => null;
  useChatDrafts.setState({ drafts: {} });
  vi.stubGlobal('fetch', vi.fn(server));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState({}, '', '/');
});

describe('the list of jobs', () => {
  it('sets the specialists apart, and finds a job by words, role and source', async () => {
    show('/bots?view=library');
    const starters = within(await screen.findByRole('list', { name: 'Starter jobs' }));
    expect(within(screen.getByRole('list', { name: 'Overdeck specialists' })).getAllByRole('listitem')).toHaveLength(1);
    expect(starters.getAllByRole('listitem')).toHaveLength(2);
    expect(document.activeElement?.textContent).toBe('Ready-made jobs');

    fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'gmail answer' } });
    expect(screen.getAllByRole('button', { name: /^Look at/ }).map((button) => button.getAttribute('aria-label'))).toEqual(['Look at it: Mail triage']);
    fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'code' } });
    expect(screen.getByText('No job fits.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show all jobs' }));
    fireEvent.change(screen.getByLabelText('Reads'), { target: { value: 'GitHub or GitLab' } });
    expect(screen.getByText('2 jobs')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Look at it: CI Doctor' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'CI Doctor' })).toBeTruthy();
    expect(window.location.search).toBe('?view=library&job=ci-doctor');
  });

  it('says that it did not load, and loads again', async () => {
    instead = () => new TypeError('Failed to fetch');
    show('/bots?view=library');
    expect((await screen.findByRole('alert')).textContent).toContain('Could not load this. Overdeck does not answer.');
    instead = () => null;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('list', { name: 'Starter jobs' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('a job', () => {
  it('shows the report of CI Doctor without any right to write, and one save makes one bot and opens its Home', async () => {
    show('/bots?view=library&job=ci-doctor');
    const found = within(await screen.findByRole('list', { name: 'Found now' }));
    expect(found.getByText('Failed: test at commit 4f1c2ab.')).toBeTruthy();
    expect(found.getByRole('link').getAttribute('href')).toBe('https://github.com/example/site/pull/9');
    expect(within(screen.getByRole('list', { name: 'What it reads' })).getByText(/is not connected for site/)).toBeTruthy();
    const facts = screen.getByTestId('bot-job-facts').textContent;
    expect(facts).toContain('It gets no account, no tool and no right to approve.');
    expect(facts).toContain('is saved as a draft and stays off');
    expect(facts).toContain('claude-haiku-5-5');
    expect(facts).toContain('about $7.20 a month');
    expect(posts).toEqual([]);

    const form = within(screen.getByRole('form', { name: 'Make the bot' }));
    // There is one project and no open question, so only the name is asked.
    expect(form.queryByLabelText('Project')).toBeNull();
    fireEvent.change(form.getByLabelText('Name'), { target: { value: 'Doc' } });
    const make = form.getByRole('button', { name: 'Make the bot' });
    fireEvent.click(make);
    fireEvent.click(make);
    await waitFor(() => expect(window.location.search).toBe('?bot=mb_new&chat=home'));
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ path: '/api/managed-bots/library/ci-doctor/create', body: { name: 'Doc', projects: ['site'], harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' } });
    expect(Object.keys(posts[0]!.body).sort()).toEqual(['answers', 'effort', 'harness', 'model', 'name', 'operationId', 'projects']);
    // The first message waits in the private chat. Nobody sent it.
    expect(useChatDrafts.getState().drafts['mb_new/home']).toMatchObject({ text: FIRST_ASK, project: 'site' });
  });

  it('asks only for what is missing, and sends nothing before that is there', async () => {
    show('/bots?view=library&job=pull-request-review');
    const form = within(await screen.findByRole('form', { name: 'Make the bot' }));
    fireEvent.click(form.getByRole('button', { name: 'Make the bot' }));
    expect(form.getByRole('alert').textContent).toBe('Still missing: a project, “Whose pull requests?”.');
    await waitFor(() => expect(document.activeElement).toBe(form.getByLabelText('Project')));
    fireEvent.change(form.getByLabelText('Project'), { target: { value: 'shop' } });
    fireEvent.change(form.getByLabelText('Whose pull requests?'), { target: { value: 'ada-example' } });
    expect(form.queryByRole('alert')).toBeNull();
    expect(posts).toEqual([]);

    instead = (path) => (path.endsWith('/create') ? json({ code: 'handle-taken', error: 'another bot has this handle' }, 409) : null);
    fireEvent.click(form.getByRole('button', { name: 'Make the bot' }));
    expect((await form.findByRole('alert')).textContent).toBe('Another bot has this handle.');
    expect((form.getByLabelText('Whose pull requests?') as HTMLInputElement).value).toBe('ada-example');
  });

  it('says what was not saved instead of opening the chat', async () => {
    instead = (path) => (path.endsWith('/create') ? json({ bot: bot(), ruleId: null, problems: ['The draft of the rule was not saved.'], replayed: false }, 201) : null);
    show('/bots?view=library&job=ci-doctor');
    fireEvent.click(await screen.findByRole('button', { name: 'Make the bot' }));
    expect(await screen.findByText('The draft of the rule was not saved.')).toBeTruthy();
    expect(window.location.search).toBe('?view=library&job=ci-doctor');
  });

  it('shows who would get each step of a playbook, and starts none', async () => {
    previews['ci-doctor'] = previewOf(ENTRY, { playbook: { text: 'version: 1', file: '~/.overdeck/context/playbooks/starter.yaml', preview: {
      playbook: { id: 'starter', title: 'Repair', revision: null, from: '' }, ready: false, inputs: [], problems: [],
      steps: [{ id: 'cause', task: 'Find the cause.', requires: ['code'], uses: [], approval: false, agent: null, reason: 'no agent can do "code"', missing: ['code'] }],
    } } });
    show('/bots?view=library&job=ci-doctor');
    expect((await screen.findByRole('list', { name: 'Steps' })).textContent).toContain('Nobody can do this step yet. No agent can do "code".');
    expect(posts).toEqual([]);
  });
});

describe('taking over a bot', () => {
  const read = async () => {
    fireEvent.change(screen.getByLabelText('Folder or archive'), { target: { value: '/home/ada/old-bot' } });
    fireEvent.click(screen.getByRole('button', { name: 'Show what is in it' }));
    return within(await screen.findByRole('list', { name: 'What would be saved' }));
  };
  const saves = () => posts.filter(({ path }) => path === '/api/managed-bots/imports');

  it('shows all of it as text and why something is left out, and saves only after the yes', async () => {
    const { container } = show('/bots?view=import');
    fireEvent.click(screen.getByRole('button', { name: 'Show what is in it' }));
    expect(screen.getByRole('alert').textContent).toBe('Name the folder or the archive first.');
    expect(posts).toEqual([]);
    const list = await read();
    expect(posts).toEqual([{ path: '/api/managed-bots/imports/preview', body: { source: 'openclaw', path: '/home/ada/old-bot' } }]);

    // An address stays text, and a hidden character is written out.
    expect(list.getByRole('region', { name: 'All of Instructions' }).textContent).toBe('You are Ops. Read https://example.com/now and [this](https://example.com/that).\\u{202e}');
    expect(container.querySelectorAll('a')).toHaveLength(0);
    const left = screen.getByRole('list', { name: 'What is left out' }).textContent;
    expect(left).toContain('It holds sign-ins. Connect the accounts again in Overdeck.');
    expect(left).toContain('It brings a program, and an import takes only text.');
    expect(saves()).toEqual([]);

    const form = within(screen.getByRole('form', { name: 'Save it' }));
    expect(screen.getByRole('form', { name: 'Save it' }).textContent).toContain('Nothing runs before you switch it on, on the page of the rules.');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Note: Friday' }));
    fireEvent.click(form.getByRole('button', { name: 'Save 3 parts' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Ops is ready' })).toBeTruthy();
    expect(saves()).toHaveLength(1);
    expect(saves()[0]!.body).toMatchObject({ source: 'openclaw', path: '/home/ada/old-bot', into: null, digest: 'digest-1', take: ['instructions', 'deploy-check', 'Every morning'], name: 'Ops', projects: [] });
    // The schedule is off. Only the page of the rules can switch it on.
    expect(screen.getByText(/One schedule is a draft and is off\./)).toBeTruthy();
    expect(posts.some(({ path }) => path.includes('rules'))).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Look at the rules' }));
    expect(window.location.search).toBe('?view=rules');
  });

  it('keeps the text of the bot where both changed, until somebody chooses the other one', async () => {
    imported = { ...IMPORT, into: { id: 'mb_new', name: 'CI Doctor' }, earlier: { id: 'mb_new', name: 'CI Doctor' }, parts: [
      part('instructions', 'instructions', 'Answer in two sentences.', { now: 'Answer briefly.', state: 'conflict' }), part('Friday', 'note', 'We release on Monday.', { now: 'We release on Friday.', state: 'changed' }), part('Old', 'note', 'Gone here.', { state: 'kept' }),
    ] };
    bots = [bot()];
    show('/bots?view=import');
    await read();
    expect(isChecked('Instructions')).toBe(false);
    expect(isChecked('Note: Friday')).toBe(true);
    expect(screen.queryByRole('checkbox', { name: 'Note: Old' })).toBeNull();
    expect(screen.getByRole('region', { name: 'What changes in Instructions' }).textContent).toContain('Removed: − Answer briefly.');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Instructions' }));
    expect(screen.queryByLabelText('Name of the new bot')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save 2 parts' }));
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0]!.body).toMatchObject({ into: 'mb_new', take: ['instructions', 'Friday'] });
    expect(saves()[0]!.body).not.toHaveProperty('name');
  });

  it('saves nothing of a source that changed meanwhile, and shows it again', async () => {
    show('/bots?view=import');
    await read();
    instead = (path) => (path.endsWith('/imports') ? json({ code: 'stale-version', error: 'The source or the bot has changed since you looked.' }, 409) : null);
    fireEvent.click(screen.getByRole('button', { name: 'Save 4 parts' }));
    expect((await screen.findByRole('alert')).textContent).toContain('has changed since you looked');
    imported = { ...IMPORT, digest: 'digest-2', parts: [part('Friday', 'note', 'We release on Monday.')] };
    fireEvent.click(screen.getByRole('button', { name: 'Show it as it is now' }));
    expect(await screen.findByText('We release on Monday.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Save 1 part' })).toBeTruthy();
  });

  it('shows why a folder was refused', async () => {
    instead = (path) => (path.endsWith('/imports/preview') ? json({ code: 'import-unsafe', error: 'The archive holds a link that leads out of it.' }, 422) : null);
    show('/bots?view=import');
    fireEvent.change(screen.getByLabelText('Folder or archive'), { target: { value: '/home/ada/bad.zip' } });
    fireEvent.click(screen.getByRole('button', { name: 'Show what is in it' }));
    expect((await screen.findByRole('alert')).textContent).toBe('The archive holds a link that leads out of it.');
    expect(screen.queryByRole('form', { name: 'Save it' })).toBeNull();
  });

  it('reads an Overdeck export from a chosen file', async () => {
    show('/bots?view=import');
    fireEvent.change(screen.getByLabelText('It comes from'), { target: { value: 'overdeck' } });
    fireEvent.change(screen.getByLabelText('The file'), { target: { files: [new File(['{"format":"overdeck-bot"}'], 'ops.json')] } });
    fireEvent.click(screen.getByRole('button', { name: 'Show what is in it' }));
    await screen.findByRole('form', { name: 'Save it' });
    expect(posts).toEqual([{ path: '/api/managed-bots/imports/preview', body: { source: 'overdeck', text: '{"format":"overdeck-bot"}' } }]);
  });
});

describe('where a bot comes from', () => {
  beforeEach(() => { bots = [bot()]; });

  it('takes a skill only after its text was read, and undoes the last import', async () => {
    imports = {
      imports: [{ id: 'mbm_1', source: 'openclaw', from: '~/old-bot', at: AT, isNew: false, state: 'done' }, { id: 'mbm_0', source: 'hermes', from: '~/older', at: AT, isNew: true, state: 'done' }],
      skills: [{ name: 'deploy-check', description: '', text: 'See https://example.com/deploys', state: 'waiting', digest: 'skill-1' }],
    };
    show('/bots?bot=mb_new&view=job');
    expect((await screen.findByRole('region', { name: 'All of deploy-check' })).textContent).toBe('See https://example.com/deploys');
    expect(screen.getByText('This bot was not made from a ready-made job.')).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Accept the skill deploy-check' }));
    expect(await screen.findByText('The bot can read deploy-check now.')).toBeTruthy();
    expect(posts[0]).toMatchObject({ path: '/api/managed-bots/mb_new/imported-skills', body: { name: 'deploy-check', decision: 'accept', digest: 'skill-1' } });

    expect(screen.queryByRole('button', { name: 'Undo the import from ~/older' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Undo the import from ~/old-bot' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Undo it' }));
    expect(await screen.findByText('The import is taken back. These stay, because they were changed since then: Friday.')).toBeTruthy();
  });

  it('shows the report of a specialist, and updates its job as it was shown', async () => {
    update = {
      job: { ...ENTRY, version: 2 }, from: 1, to: 2, sources: previewOf(ENTRY).sources, asksFor: ['GitHub or GitLab: the logs of a check'], digest: 'update-1', applied: false,
      parts: [{ part: 'instructions', state: 'update', now: 'Say what failed.', next: 'Say what failed and why.' }, { part: 'purpose', state: 'kept', now: 'Mine', next: 'Theirs' }],
    };
    report = { specialist: 'ci-doctor', title: 'CI Doctor', at: AT, projects: ['site'], headline: 'Main is red.', unread: ['the pull requests of shop'], sections: [{ title: 'Failed checks', more: 0, findings: [{ id: 'check:1', projectKey: 'site', title: 'SITE-4 Round', says: 'test failed', url: '/issues/SITE-4', send: 'Ask it to look', digest: 'finding-1' }] }] };
    show('/bots?bot=mb_new&view=job');
    fireEvent.click(await screen.findByRole('button', { name: 'Ask it to look: SITE-4 Round' }));
    expect(await screen.findByText('CI Doctor has it now. Its answer comes in its chats.')).toBeTruthy();
    expect(posts[0]!.body).toMatchObject({ finding: 'check:1', digest: 'finding-1' });
    expect(screen.getByText('Could not be read now: the pull requests of shop.')).toBeTruthy();
    expect(screen.getByText('You changed these yourself, so they stay: purpose.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Update the bot' }));
    expect(await screen.findByText('The bot has version 2 of its job now.')).toBeTruthy();
    expect(posts[1]).toMatchObject({ path: '/api/managed-bots/mb_new/library', body: { digest: 'update-1' } });
  });

  it('shows what an export holds and leaves out, and says where a bot of another computer is', async () => {
    const page = show('/bots?bot=mb_new&view=job');
    fireEvent.click(await screen.findByRole('button', { name: 'See what the file holds' }));
    expect((await screen.findByRole('region', { name: 'What the file holds' })).textContent).toContain('"instructions": "Say why."');
    expect(screen.getByRole('list', { name: 'What stays here' }).textContent).toContain('Records of chats stay here.');
    page.unmount();
    imports = null;
    bots = [bot({ hostLabel: 'Laptop' })];
    show('/bots?bot=mb_new&view=job');
    expect(await screen.findByText(/CI Doctor is kept on Laptop\./)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
