import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../wsTransport', () => ({ dashboardMutationJsonHeaders: async () => ({ 'x-csrf': 'token' }) }));

import { useImageLightboxStore } from '../../components/chat/ImageLightbox';
import { isPicturePath, openImagePath } from '../openImagePath';

const PATH = '/home/op/repo/shots/a b.png';
const fetchMock = vi.fn<typeof fetch>();
const image = () => useImageLightboxStore.getState().image;

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  useImageLightboxStore.getState().close();
  vi.unstubAllGlobals();
});

describe('openImagePath (PAN-7375)', () => {
  it('opens the explorer download of a file inside a project, without telling other tabs', async () => {
    fetchMock.mockResolvedValue(Response.json({ projectKey: 'p', deckKey: 'p', rootId: 'project:p', relPath: 'shots/a b.png', kind: 'file' }));

    expect(await openImagePath(PATH, 'a b.png')).toBe('opened');

    expect(image()).toEqual({ src: '/api/explorer/download?root=project%3Ap&path=shots%2Fa%20b.png&inline=1', alt: 'a b.png' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/ui/open');
    expect(init).toMatchObject({ method: 'POST', headers: { 'x-csrf': 'token' }, body: JSON.stringify({ path: PATH, dryRun: true }) });
  });

  it.each([
    ['a path outside every project', () => Promise.resolve(Response.json({ error: 'outside-projects' }, { status: 404 }))],
    ['a folder', () => Promise.resolve(Response.json({ rootId: 'project:p', relPath: 'x.png', kind: 'dir' }))],
    ['a server that cannot be reached', () => Promise.reject(new TypeError('Failed to fetch')), 'failed'],
    ['an answer that is not JSON', () => Promise.resolve(new Response('<html>')), 'failed'],
    ['a server error', () => Promise.resolve(Response.json({ error: 'internal' }, { status: 500 })), 'failed'],
    ['a file that is gone', () => Promise.resolve(Response.json({ error: 'not-found' }, { status: 404 })), 'missing'],
  ])('shows nothing for %s', async (_case, answer, result = 'refused') => {
    fetchMock.mockImplementation(answer);

    expect(await openImagePath(PATH, 'a b.png')).toBe(result);
    expect(image()).toBeNull();
  });
});

describe('isPicturePath', () => {
  it.each(['/a.png', '/a.JPG', '/a.jpeg', '/a.gif', '/a.webp'])('takes %s', (path) => expect(isPicturePath(path)).toBe(true));
  it.each(['/a.svg', '/a.avif', '/a.png:12', '/a.png.txt', '/png'])('leaves %s', (path) => expect(isPicturePath(path)).toBe(false));
});
