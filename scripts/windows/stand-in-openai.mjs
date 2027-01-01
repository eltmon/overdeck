/**
 * PAN-8322: a stand-in for OpenAI's Responses API, so that CI runs the real Codex without an account.
 *
 * `codex-conversation.mjs` runs it in its own process. What it answers depends only on the end of the thread:
 *   "ask me …"          a call of Codex's own question tool, which returns at once
 *   "run a command"     a command that writes a file and prints it, valid in PowerShell
 *   the operator's answer to that question   `mock-reply:answered <answer>`
 *   the result of the command                `mock-reply:done <its last line>`
 *   a question of Codex's own reviewer, whether a command may run   yes
 *   everything else     `mock-reply:<text>`
 * The facts about the protocol were read from codex-cli 0.180.0.
 */
import { createServer } from 'node:http';
import { zstdDecompressSync } from 'node:zlib';

export const QUESTION = 'Which color do you want?';
const COMMAND = 'Set-Content mock-output.txt mock-output; Get-Content mock-output.txt';

const textsOf = (content) => (typeof content === 'string' ? [content] : (content ?? []).map(({ text }) => text ?? ''));

/** Codex puts its own notes into the thread as messages of the user. */
const isNote = (text) => /^\s*<\w/.test(text);

/** The words of the user's last message, or '' when there is none. */
function lastWords(input) {
  const said = input.filter(({ role }) => role === 'user').flatMap(({ content }) => textsOf(content));
  return said.findLast((text) => text.trim() !== '' && !isNote(text))?.trim() ?? '';
}

/** Codex can ask a model, in place of the user, whether a command may run. It names the form of that answer. */
const isReview = ({ text }) => text?.format?.schema?.properties?.outcome !== undefined;

/** The one item that answers a request body. */
export function answerTo(body) {
  const { input = [] } = body;
  const items = typeof input === 'string' ? [{ role: 'user', content: input }] : input;
  const id = `${items.length}`;
  const words = (text) => ({ type: 'message', role: 'assistant', id: `msg_${id}`, content: [{ type: 'output_text', text }] });

  if (isReview(body)) return words(JSON.stringify({ outcome: 'allow' }));

  const result = items.at(-1);
  if (result?.type === 'function_call_output') return words('I asked. I go on when you answer.');
  if (result?.type === 'custom_tool_call_output') {
    const lines = textsOf(result.output).join('\n').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    return words(`mock-reply:done ${lines.at(-1) ?? ''}`);
  }

  const said = lastWords(items);
  if (said.startsWith('Operator answered your question')) return words(`mock-reply:answered ${/^A: (.*)$/m.exec(said)?.[1].trim() ?? ''}`);
  if (said.startsWith('ask me')) {
    return {
      type: 'function_call', id: `fc_${id}`, call_id: `call_ask_${id}`, name: 'request_user_input_async',
      arguments: JSON.stringify({ questions: [{ title: QUESTION, options: ['Red', 'Blue'] }] }),
    };
  }
  if (said.startsWith('run a command')) {
    return {
      type: 'custom_tool_call', id: `ctc_${id}`, call_id: `call_run_${id}`, namespace: 'functions', name: 'exec',
      input: `const r = await tools.exec_command({ cmd: ${JSON.stringify(COMMAND)} }); text(r.output);`,
    };
  }
  return words(`mock-reply:${said}`);
}

async function handle(request, response, requests) {
  const { pathname } = new URL(request.url, 'http://stand-in');
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  if (request.method !== 'POST' || pathname !== '/v1/responses') {
    return response.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: pathname } }));
  }
  const raw = Buffer.concat(chunks);
  const body = JSON.parse(request.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(raw) : raw);
  const item = answerTo(body);
  const last = Array.isArray(body.input) ? body.input.at(-1) : undefined;
  requests.push({ model: body.model, item, result: last?.output, review: isReview(body) });

  const base = { id: `resp_${requests.length}`, object: 'response', created_at: Math.floor(Date.now() / 1000), model: body.model };
  const usage = { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 };
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  for (const event of [
    { type: 'response.created', response: { ...base, status: 'in_progress', output: [] } },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { ...base, status: 'completed', output: [item], usage } },
  ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  return response.end();
}

/**
 * Listens on this computer only; port 0 takes a free one. `requests` grows with every request: its
 * model, the item that answered it, and the result of a tool that it brought.
 */
export async function startStandInOpenAi(port = 0) {
  const requests = [];
  const server = createServer((request, response) => {
    handle(request, response, requests).catch((error) => {
      console.error(`stand-in for OpenAI: ${error.stack}`);
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  // Codex tries a WebSocket first. After this answer it uses plain requests; a 404 costs five retries.
  server.on('upgrade', (_request, socket) => socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'));
  await new Promise((done, fail) => server.once('error', fail).listen(port, '127.0.0.1', done));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, close: () => server.close() };
}
