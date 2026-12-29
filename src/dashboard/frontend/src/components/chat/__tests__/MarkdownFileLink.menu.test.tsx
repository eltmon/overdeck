/**
 * PAN-7869: every menu item of a file link does what its label says, on every surface.
 * Each cell checks the whole menu, clicks every item, and compares everything that happened
 * with the one effect of the label. A label without an entry in EFFECTS fails.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { WS_METHODS } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Everything a click made happen, in order. */
const happened = vi.hoisted(() => [] as string[]);
const requests = vi.hoisted(() => [] as string[]);
const readFileAtPath = vi.hoisted(() => vi.fn());

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: async () => ({}),
  getTransport: () => ({
    request: async (connect: (client: Record<string, unknown>) => unknown) =>
      connect({
        [WS_METHODS.getAvailableEditors]: async () => { requests.push('editors'); return { editors: ['cursor', 'vscode'] }; },
        [WS_METHODS.getAvailableBrowsers]: async () => { requests.push('browsers'); return { browsers: ['default-browser', 'firefox'] }; },
        [WS_METHODS.shellOpenInEditor]: async (input: { cwd: string; editor: string; reveal?: boolean }) => {
          happened.push(input.reveal ? `folder of ${input.cwd}` : `program ${input.editor} ${input.cwd}`);
        },
        [WS_METHODS.shellOpenInBrowser]: async (input: { path: string; browser: string }) => { happened.push(`browser ${input.browser} ${input.path}`); },
        [WS_METHODS.readFileAtPath]: readFileAtPath,
      }),
  }),
}));
// No file here is outside of the projects (PAN-7858).
vi.mock('../../explorer/outside/outsideFiles', () => ({ fetchOutsideFile: async () => ({ place: 'home', state: 'allowed' }) }));
const changesCtx = vi.hoisted(() => ({ value: null as unknown }));
vi.mock('../conversationChanges/ConversationChangesScope', () => ({ useConversationChangesContext: () => changesCtx.value }));

import { useFileOverlayStore } from '../../../lib/fileOverlayStore';
import { useXbriefFileStore } from '../../../lib/xbriefFileStore';
import { StageDeckProvider } from '../../Stage/StageDeckContext';
import { useImageLightboxStore } from '../ImageLightbox';
import { MarkdownFileLink } from '../MarkdownFileLink';

const REPO = '/home/op/repo';
const FILES = { Markdown: 'docs/a.md', plan: 'plans/a.xbrief.json', picture: 'shots/a.png', code: 'src/a.ts' } as const;
type FileKind = keyof typeof FILES;
type Surface = 'Stage' | 'no Stage' | 'phone';

const COPY = ['Copy relative path', 'Copy full path'];
const BROWSERS = ['Open in browser', 'Open in Firefox'];
const PLAN = ['Open in plan viewer', 'Open as JSON'];
const STAGE = ['Open diff', 'Open beside', 'Reveal in files'];
const FOLDER = 'Open containing folder';

const MENUS: Record<Surface, Record<FileKind, string[]>> = {
  Stage: {
    Markdown: [...STAGE, 'Open in internal editor', 'Open in Cursor', 'Open in VS Code', ...BROWSERS, FOLDER, ...COPY],
    plan: [...PLAN, ...STAGE, 'Open in Cursor', FOLDER, ...COPY],
    picture: [...STAGE, 'Open in Cursor', ...BROWSERS, FOLDER, ...COPY],
    code: [...STAGE, 'Open in Cursor', FOLDER, ...COPY],
  },
  'no Stage': {
    Markdown: ['Open in internal editor', 'Open in Cursor', 'Open in VS Code', ...BROWSERS, FOLDER, ...COPY],
    plan: [...PLAN, 'Open in Cursor', FOLDER, ...COPY],
    picture: ['Open in Cursor', ...BROWSERS, FOLDER, ...COPY],
    code: ['Open in Cursor', FOLDER, ...COPY],
  },
  phone: {
    Markdown: ['Open in internal editor', ...COPY],
    plan: [...PLAN, ...COPY],
    picture: COPY,
    code: COPY,
  },
};

/** The one thing each label promises, for a file at `rel` with the absolute path `abs`. */
const EFFECTS: Record<string, (rel: string, abs: string, surface: Surface) => string> = {
  'Open diff': (rel) => `diff ${rel}`,
  'Open beside': (rel) => `beside ${rel}`,
  'Reveal in files': (rel) => `reveal ${rel}`,
  'Open in internal editor': (_rel, abs, surface) => (surface === 'Stage' ? `editor pane ${abs}` : `editor over the page ${abs}`),
  'Open in plan viewer': (rel, abs, surface) => (surface === 'Stage' ? `beside ${rel} preview` : `plan viewer ${abs}`),
  'Open as JSON': (rel, abs, surface) => (surface === 'Stage' ? `beside ${rel} edit` : `plan as JSON ${abs}`),
  'Open in Cursor': (_rel, abs) => `program cursor ${abs}:3`,
  'Open in VS Code': (_rel, abs) => `program vscode ${abs}:3`,
  'Open in browser': (_rel, abs) => `browser default-browser ${abs}`,
  'Open in Firefox': (_rel, abs) => `browser firefox ${abs}`,
  'Open containing folder': (_rel, abs) => `folder of ${abs}`,
  'Copy relative path': (rel) => `copy ${rel}`,
  'Copy full path': (_rel, abs) => `copy ${abs}:3`,
};

const log = (what: string) => (...args: unknown[]) => { happened.push([what, ...args.filter((arg) => typeof arg === 'string')].join(' ')); };

function stageContext(rel: string) {
  return {
    conversation: { name: 'c1' },
    rootId: 'project:p',
    openDiffWindow: vi.fn(),
    stage: {
      rootId: 'project:p',
      rootPathOf: (path: string) => path,
      repoPathOfAbs: (abs: string) => abs.slice(REPO.length + 1),
      openDiff: (target: { path: string }) => { happened.push(`diff ${target.path}`); },
      openBeside: log('beside'),
      reveal: log('reveal'),
      showInFiles: log('show'),
    },
    changes: {
      conversation: 'c1', repoRoot: REPO, rootId: null, branch: 'main', scope: 'conversation', commits: [],
      uncommitted: [{ path: rel, status: 'M', additions: 1, deletions: 0, attribution: 'lines', turnIds: [] }],
      totals: { files: 1, additions: 1, deletions: 0, commitsPushed: 0, commitsLocal: 0, uncommittedFiles: 1 },
    },
  };
}

function show(surface: Surface, kind: FileKind) {
  const rel = FILES[kind];
  const abs = `${REPO}/${rel}`;
  window.history.replaceState(null, '', surface === 'phone' ? '/m?conversation=1' : '/popout/conversation/1');
  changesCtx.value = surface === 'Stage' ? stageContext(rel) : null;
  const deck = surface === 'Stage' ? { deckKey: 'p', openOrFocusEditorPane: (path: string) => { happened.push(`editor pane ${path}`); }, openOrFocusAgentPane: log('agent') } : null;
  render(
    <StageDeckProvider value={deck}>
      <MarkdownFileLink filePath={abs} targetPath={`${abs}:3`} displayPath={rel} basename={rel.split('/').at(-1)!} />
    </StageDeckProvider>,
  );
  return { rel, abs, link: screen.getByRole('link') };
}

async function openMenu(link: HTMLElement) {
  fireEvent.contextMenu(link);
  return screen.findAllByRole('menuitem');
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

let unsubscribe: Array<() => void> = [];
beforeEach(() => {
  localStorage.clear();
  requests.length = 0;
  readFileAtPath.mockReset();
  useFileOverlayStore.setState({ target: null, historyToken: null });
  useXbriefFileStore.setState({ target: null });
  useImageLightboxStore.getState().close();
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { happened.push(`copy ${text}`); } } });
  unsubscribe = [
    useFileOverlayStore.subscribe((now, was) => { if (now.target && now.target !== was.target) happened.push(`${now.target.problem ? 'problem' : 'editor'} over the page ${now.target.path}`); }),
    useXbriefFileStore.subscribe((now) => { if (now.target) happened.push(`${now.target.json ? 'plan as JSON' : 'plan viewer'} ${now.target.path}`); }),
    useImageLightboxStore.subscribe((now) => { if (now.image) happened.push(`lightbox ${now.image.alt}`); }),
  ];
  happened.length = 0;
});
afterEach(() => {
  fireEvent.keyDown(document, { key: 'Escape' });
  for (const stop of unsubscribe) stop();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

const cells = (Object.keys(MENUS) as Surface[]).flatMap((surface) => (Object.keys(FILES) as FileKind[]).map((kind) => [surface, kind] as const));

describe('the menu of a file link', () => {
  it.each(cells)('on %s, for a %s file: each item does what it says and nothing else', async (surface, kind) => {
    const { link } = show(surface, kind);
    const labels = (await openMenu(link)).map((item) => item.textContent!);
    expect(labels).toEqual(MENUS[surface][kind]);
    cleanup();

    for (const label of labels) {
      const effect = EFFECTS[label];
      if (!effect) throw new Error(`"${label}" has no entry in EFFECTS: say what it does.`);
      useFileOverlayStore.setState({ target: null, historyToken: null });
      useXbriefFileStore.setState({ target: null });
      const file = show(surface, kind);
      await openMenu(file.link);
      happened.length = 0;
      fireEvent.click(screen.getByRole('menuitem', { name: label }));
      await waitFor(() => expect(happened).not.toEqual([]));
      await settle();
      expect(happened, label).toEqual([effect(file.rel, file.abs, surface)]);
      cleanup();
    }
  });
});

describe('a file link on the phone', () => {
  it.each(Object.keys(FILES) as FileKind[])('opens the menu of a %s file without a request', async (kind) => {
    await openMenu(show('phone', kind).link);
    expect(requests).toEqual([]);
  });

  it('opens Markdown inside, whatever editor was remembered, and keeps that choice', async () => {
    localStorage.setItem('overdeck:markdown-open-target', 'cursor');
    const { link, abs } = show('phone', 'Markdown');
    fireEvent.click(link);
    await settle();
    expect(happened).toEqual([`editor over the page ${abs}`]);
    await openMenu(link);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open in internal editor' }));
    expect(localStorage.getItem('overdeck:markdown-open-target')).toBe('cursor');
    expect(requests).toEqual([]);
  });

  it('says that it cannot show a code file, and starts no program', async () => {
    const { link, abs } = show('phone', 'code');
    fireEvent.click(link);
    await settle();
    expect(happened).toEqual([`problem over the page ${abs}`]);
    expect(useFileOverlayStore.getState().target?.problem?.message).toBe("Overdeck can't show this kind of file on the phone.");
  });

  it('tries a .json file as a plan and a picture in the lightbox first', async () => {
    window.history.replaceState(null, '', '/m');
    const json = '/home/op/data.json';
    render(<MarkdownFileLink filePath={json} targetPath={json} displayPath="data.json" basename="data.json" />);
    readFileAtPath.mockResolvedValueOnce({ text: '{}', mtimeMs: 1, writable: false });
    fireEvent.click(screen.getByRole('link'));
    await waitFor(() => expect(happened).toEqual([`plan viewer ${json}`]));
    happened.length = 0;
    readFileAtPath.mockRejectedValueOnce(new Error('Unsupported file type'));
    fireEvent.click(screen.getByRole('link'));
    await waitFor(() => expect(happened).toEqual([`problem over the page ${json}`]));
    cleanup();

    happened.length = 0;
    vi.stubGlobal('fetch', async () => Response.json({ rootId: 'project:p', relPath: FILES.picture, kind: 'file' }));
    fireEvent.click(show('phone', 'picture').link);
    await waitFor(() => expect(happened).toEqual(['lightbox a.png']));
  });
});
