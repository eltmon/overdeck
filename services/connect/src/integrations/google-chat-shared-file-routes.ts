/**
 * The public side of a shared file (PAN-8329 WI-1): `GET /f/:id/:key` is a page and `GET /f/:id/:key/file` the bytes.
 *
 * Only the files host serves them, and it serves nothing else, so no uploaded byte shares an origin with a sign-in
 * page (D-4). The page holds no byte of the file, because link previews and scanners open links; it starts the
 * download with a meta refresh, without a script (D-5).
 *
 * The address holds the key: nothing here logs it, no referrer leaves the page, and every "no" is the same page.
 */
import type { Handler, RequestContext } from '../routes.ts';
import { callSharedFile, HDR_SHARED_FILE_NAME, SHARED_FILE_ID_RE, SHARED_FILE_KEY_RE } from './google-chat-shared-file.ts';
import { escapeHtml, htmlDocument, htmlPage } from './pages.ts';

export const SHARED_FILE_PATHS = { page: '/f/:id/:key', file: '/f/:id/:key/file' } as const;

/** The link that a card carries. `filesBase` is `filesBaseUrl(env)`. */
export function sharedFileUrl(filesBase: string, id: string, key: string): string {
  return `${filesBase}/f/${id}/${key}`;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export const sharedFilePage: Handler = async (_req, rc) => {
  const res = await ask(rc, 'page');
  if (!res.ok) return res;
  const file = (await res.json()) as { name: string; size: number; expiresAt: number };
  // Both parts passed their patterns, so the path is safe in an attribute.
  const download = `/f/${rc.params['id']}/${rc.params['key']}/file`;
  return hidden(htmlDocument(200, file.name, `<p>${sizeText(file.size)}</p>
<p><a href="${download}">Download</a></p>
<p>This link works until ${endText(file.expiresAt)}. Everybody who has it can download the file.</p>
<p>Somebody sent you this file with Overdeck. Open it only if you expected it. Something wrong? <a href="mailto:support@overdeck.ai">support@overdeck.ai</a></p>`,
  `<meta http-equiv="refresh" content="0;url=${download}">`));
};

export const sharedFileDownload: Handler = async (_req, rc) => {
  const res = await ask(rc, 'file');
  if (!res.ok) return res;
  return hidden(new Response(res.body, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': res.headers.get('Content-Length') ?? '',
      'Content-Disposition': attachment(decodeURIComponent(res.headers.get(HDR_SHARED_FILE_NAME) ?? 'file')),
      'Content-Security-Policy': "sandbox; default-src 'none'",
      'Referrer-Policy': 'no-referrer',
    },
  }));
};

/** The object's answer, or the page that says why there is none. */
async function ask({ env, params }: RequestContext, call: 'page' | 'file'): Promise<Response> {
  const { id: hex = '', key = '' } = params;
  if (!SHARED_FILE_ID_RE.test(hex) || !SHARED_FILE_KEY_RE.test(key)) return ended();
  let id: DurableObjectId;
  try {
    // It refuses an id that Cloudflare did not make, so a made-up link creates no object.
    id = env.INSTALLS.idFromString(hex);
  } catch {
    return ended();
  }
  if (env.INTEGRATION_LIMIT && !(await env.INTEGRATION_LIMIT.limit({ key: `google-chat-shared-file:${hex}` })).success) {
    const busy = hidden(htmlPage(429, 'Too many downloads right now', 'Wait a minute and open the link again.'));
    busy.headers.set('Retry-After', '60');
    return busy;
  }
  const res = await callSharedFile(env, id, call, { key });
  if (res.ok) return res;
  await res.body?.cancel();
  // Trouble on our side says nothing about the file, so the link is worth another try.
  return res.status >= 500 ? hidden(htmlPage(503, 'This did not work', 'Open the link again in a minute.')) : ended();
}

function ended(): Response {
  return hidden(htmlPage(404, 'This link has ended', 'The file is no longer here, or the link is not complete. Ask the person who sent it to send it again.'));
}

/** Keeps an answer out of search engines. */
function hidden(res: Response): Response {
  res.headers.set('X-Robots-Tag', 'noindex');
  return res;
}

/** RFC 6266: an ASCII name for old browsers and the real one. src/lib/http/download-headers.ts needs `node:path`. */
function attachment(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\%]/gu, '_');
  const encoded = encodeURIComponent(name).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/** `812 bytes`, `24 KB`, `2.4 MB`; the units of the 5 MB limit. */
export function sizeText(bytes: number): string {
  if (bytes < 1_024) return bytes === 1 ? '1 byte' : `${bytes} bytes`;
  const kb = Math.round(bytes / 1_024);
  return kb < 1_024 ? `${kb} KB` : `${(bytes / 1_048_576).toFixed(1).replace(/\.0$/, '')} MB`;
}

/** `7 January 2027, 21:14 UTC` */
function endText(at: number): string {
  const date = new Date(at);
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}, ${date.toISOString().slice(11, 16)} UTC`;
}
