// PAN-6243 WI-12 (FR-2, FR-3, FR-13): the gateway's own HTML pages. Each is a
// full document with one nonce'd <style> and no script; every inserted value
// is escaped. The machine's authorize page is not here: the gateway proxies
// the machine's own page (WI-14).

const PAGE_STYLE = `body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5;color:#1a1a1a;background:#fafafa}
h1{font-size:1.4rem}.button{display:inline-block;padding:.5rem 1rem;border:1px solid currentColor;border-radius:4px;text-decoration:none;color:inherit;background:none;font:inherit;cursor:pointer}
.notice{font-weight:600}label{display:block;margin:.5rem 0}input[type=text],input[type=password]{display:block;width:100%;padding:.4rem;font:inherit}
@media (prefers-color-scheme:dark){body{color:#eee;background:#161616}}`;

const TITLE = 'Sign in to Overdeck';

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function page(nonce: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${TITLE}</title>
<style nonce="${escapeHtml(nonce)}">${PAGE_STYLE}</style>
</head>
<body>
<h1>${TITLE}</h1>
${body}
</body>
</html>
`;
}

export function renderLandingPage(input: {
  nonce: string;
  clientName: string;
  redirectHost: string;
  accountHref: string;
  reviewHref: string | null;
}): string {
  const review = input.reviewHref === null ? '' : `\n<p><a href="${escapeHtml(input.reviewHref)}">App reviewer sign-in</a></p>`;
  return page(
    input.nonce,
    `<p>${escapeHtml(input.clientName)} wants to connect to one of your Overdeck machines through mcp.overdeck.ai.</p>
<p>It will send you back to ${escapeHtml(input.redirectHost)}.</p>
<p>overdeck.ai can read the MCP traffic of this connection. Your machine's own address stays encrypted end to end.</p>
<p><a class="button" href="${escapeHtml(input.accountHref)}">Continue with overdeck.ai</a></p>${review}`,
  );
}

export function renderPickerPage(input: {
  nonce: string;
  flowId: string;
  machines: ReadonlyArray<{ label: string; hostLabel: string }>;
  notice: string | null;
}): string {
  const notice = input.notice === null ? '' : `<p class="notice">${escapeHtml(input.notice)}</p>\n`;
  if (input.machines.length === 0) {
    return page(
      input.nonce,
      `${notice}<p>No machine of yours is reachable through mcp.overdeck.ai. Turn on Reachable through mcp.overdeck.ai in Settings → Anywhere on the machine, then press Check again.</p>
<p><a class="button" href="/oauth/pick?flow=${escapeHtml(encodeURIComponent(input.flowId))}">Check again</a></p>`,
    );
  }
  const radios = input.machines
    .map(
      (machine, i) =>
        `<label><input type="radio" name="machine" value="${escapeHtml(machine.hostLabel)}"${i === 0 ? ' checked' : ''}> ${escapeHtml(machine.label)} (${escapeHtml(machine.hostLabel)})</label>`,
    )
    .join('\n');
  return page(
    input.nonce,
    `${notice}<p>Choose the machine to connect</p>
<form method="post" action="/oauth/pick">
<input type="hidden" name="flow" value="${escapeHtml(input.flowId)}">
${radios}
<p><button class="button" type="submit">Connect</button></p>
</form>
<p>overdeck.ai can read the MCP traffic of this connection.</p>`,
  );
}

export function renderReviewLoginPage(input: { nonce: string; flowId: string; error: string | null }): string {
  const error = input.error === null ? '' : `<p class="notice">${escapeHtml(input.error)}</p>\n`;
  return page(
    input.nonce,
    `${error}<form method="post" action="/oauth/review-login">
<input type="hidden" name="flow" value="${escapeHtml(input.flowId)}">
<label>Username <input type="text" name="username" autocomplete="username"></label>
<label>Password <input type="password" name="password" autocomplete="current-password"></label>
<p><button class="button" type="submit">Sign in</button></p>
</form>`,
  );
}

export function renderErrorPage(input: { nonce: string; message: string }): string {
  return page(input.nonce, `<p>${escapeHtml(input.message)}</p>`);
}
