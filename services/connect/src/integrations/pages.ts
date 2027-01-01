/**
 * The connect Worker's integration pages (PAN-6957 WI-5, moved from linear-routes.ts unchanged).
 *
 * Every page is plain HTML with no script, no external resource and every value escaped, served with
 * `default-src 'none'`. A leaf module: the Linear, Slack and Jira routes and the owner check share it.
 */

/** An HTML page with no script, no external resource and every value escaped. */
export function htmlPage(status: number, title: string, message: string): Response {
  return htmlDocument(status, title, `<p>${escapeHtml(message)}</p>`);
}

/** The same page with its own markup: `content` and `head` are HTML, so the caller escapes every value in them. */
export function htmlDocument(status: number, title: string, content: string, head = ''): Response {
  const body = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:34rem;margin:4rem auto;padding:0 1rem;line-height:1.5}h1{font-size:1.25rem}</style>${head === '' ? '' : `\n${head}`}
</head>
<body>
<h1>${escapeHtml(title)}</h1>
${content}
</body>
</html>
`;
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}
