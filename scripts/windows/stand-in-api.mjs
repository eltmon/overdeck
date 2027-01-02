/**
 * PAN-8132: a stand-in for the Anthropic Messages API, so that CI runs the real Claude Code
 * without an account.
 *
 * `first-conversation.mjs` runs it in its own process. What it answers depends only on the last
 * message of the user:
 *   "ask me …"          an AskUserQuestion call
 *   "run a command …"   a Bash call that writes a file, which Claude Code asks about without the hook
 *   "A small game …"    a call that writes `index.html` into `gameFolder`; "Make it slower" writes it again (PAN-8319)
 *   a refused question  the question as text, as a model does when the tool is denied
 *   the operator's answer to that question   `mock-reply:answered`
 *   everything else     `mock-reply:<text>`
 * Lines at the start that attach a file (`@<path>`) are not part of that text (PAN-8238).
 */
import { createServer } from 'node:http';
import { join } from 'node:path';

export const QUESTION = 'Which color do you want?';
const ASK = { questions: [{ question: QUESTION, header: 'Color', multiSelect: false, options: [{ label: 'Red', description: 'Like fire' }, { label: 'Blue', description: 'Like water' }] }] };

/**
 * A game for the trial: Enter starts it, and only its title says so. Overdeck reads the title again when the address
 * changes, so the page changes its address too.
 */
const game = (title) => `<!doctype html>
<meta charset="utf-8"><title>${title}</title>
<h1>Press Enter to start</h1>
<script>
addEventListener('keydown', ({ key }) => {
  if (key === 'Enter') { document.title = 'Playing'; location.hash = 'playing'; }
});
</script>
`;

const blocksOf = ({ content }) => (typeof content === 'string' ? [{ type: 'text', text: content }] : content ?? []);

/** Claude Code puts its own notes into the turn as blocks of their own. */
const isNote = (text) => /^\s*<(system-reminder|local-command|command-)/.test(text);

/** The content blocks of the answer to a request body. */
export function answerTo({ messages = [], tools = [] }, gameFolder = '') {
  // The last message can have the role `system`: Claude Code adds one.
  const blocks = blocksOf(messages.findLast(({ role }) => role === 'user') ?? {});
  const text = (value) => [{ type: 'text', text: value }];

  const result = blocks.findLast(({ type }) => type === 'tool_result');
  if (result) {
    const call = messages.flatMap(blocksOf).find(({ type, id }) => type === 'tool_use' && id === result.tool_use_id);
    if (call?.name === 'AskUserQuestion') return text(`I would like to know: ${QUESTION}`);
    const output = blocksOf(result).map((block) => block.text ?? '').join(' ').trim();
    return text(`mock-reply:${result.is_error ? 'refused' : 'done'} ${output}`);
  }

  const said = blocks.filter(({ type, text: value }) => type === 'text' && !isNote(value)).at(-1)?.text.trim().replace(/^(?:@.*(?:\r?\n|$))+/, '').trim() ?? '';
  const call = (name, input) => (tools.some((tool) => tool.name === name)
    ? [{ type: 'tool_use', id: `toolu_${name}_${messages.length}`, name, input }]
    : text(`mock-reply:no tool ${name}`));
  if (said.includes('Operator answered the pending question')) return text('mock-reply:answered');
  if (said.startsWith('ask me')) return call('AskUserQuestion', ASK);
  if (said.startsWith('run a command')) return call('Bash', { command: 'echo mock-output > mock-output.txt && cat mock-output.txt', description: 'Write a word and print it' });
  const title = said.startsWith('A small game') ? 'Space game' : said === 'Make it slower' ? 'Space game 2' : null;
  if (gameFolder && title) return call('Write', { file_path: join(gameFolder, 'index.html'), content: game(title) });
  return text(`mock-reply:${said}`);
}

function* events(message) {
  const { content, stop_reason, ...start } = message;
  yield { type: 'message_start', message: { ...start, content: [], stop_reason: null } };
  for (const [index, block] of content.entries()) {
    const call = block.type === 'tool_use';
    yield { type: 'content_block_start', index, content_block: call ? { ...block, input: {} } : { type: 'text', text: '' } };
    yield { type: 'content_block_delta', index, delta: call ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } : { type: 'text_delta', text: block.text } };
    yield { type: 'content_block_stop', index };
  }
  yield { type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 1 } };
  yield { type: 'message_stop' };
}

async function handle(request, response, received, gameFolder) {
  const send = (status, body) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  const { pathname } = new URL(request.url, 'http://stand-in');
  let raw = '';
  for await (const chunk of request.setEncoding('utf8')) raw += chunk;
  if (request.method !== 'POST' || !pathname.startsWith('/v1/messages')) return send(404, { type: 'error', error: { type: 'not_found_error', message: pathname } });
  if (pathname === '/v1/messages/count_tokens') return send(200, { input_tokens: 1 });
  if (pathname !== '/v1/messages') return send(404, { type: 'error', error: { type: 'not_found_error', message: pathname } });

  const body = JSON.parse(raw);
  received.push(...(body.messages ?? []).filter(({ role }) => role === 'user').flatMap(blocksOf));
  const content = answerTo(body, gameFolder);
  const message = {
    id: `msg_${Date.now()}`, type: 'message', role: 'assistant', model: body.model, content,
    stop_reason: content[0].type === 'tool_use' ? 'tool_use' : 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
  };
  if (!body.stream) return send(200, message);
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  for (const event of events(message)) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  return response.end();
}

/**
 * Listens on this computer only; port 0 takes a free one. `received` grows with the content
 * blocks of the user in every request, so it shows what the agent could read of a file. Without
 * `gameFolder` it makes no game.
 */
export async function startStandInApi(port = 0, gameFolder = '') {
  const received = [];
  const server = createServer((request, response) => {
    handle(request, response, received, gameFolder).catch((error) => {
      console.error(`stand-in API: ${error.stack}`);
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  await new Promise((done, fail) => server.once('error', fail).listen(port, '127.0.0.1', done));
  return { url: `http://127.0.0.1:${server.address().port}`, received, close: () => server.close() };
}
