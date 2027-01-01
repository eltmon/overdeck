/**
 * PAN-8321: a stand-in for Google's Gemini API, so that CI runs the real `agy` without an account.
 *
 * `trial.mjs` runs it in its own process, and agy reaches it through GOOGLE_GEMINI_BASE_URL. What it
 * answers depends only on what came after the last answer of the model:
 *   "ask me …"          an `ask_question` call
 *   "run a command …"   a `run_command` call that writes COMMAND_FILE
 *   a tool's result     `mock-reply:answered <the text of the result>`
 *   everything else     `mock-reply:<the words of the user>`
 * agy refuses a call whose arguments have other names. A request without tools is a side call of agy to
 * a small model, for example for a title, and gets plain text.
 */
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { join } from 'node:path';

export const QUESTION = 'Which color do you want?';
export const COMMAND_FILE = 'google-trial-command.txt';

const text = (value) => [{ text: value }];
// agy wants a signature on every call of a model that thinks.
const call = (name, args) => [{ functionCall: { name, args }, thoughtSignature: 'c2ln' }];

/** The words of the user, which agy wraps, without the context that Overdeck puts before the first ones; undefined when the part holds only notes of agy itself. */
const wordsOf = (part) => /<USER_REQUEST>([\s\S]*)<\/USER_REQUEST>/.exec(part.text ?? '')?.[1].replace(/<overdeck-context>[\s\S]*<\/overdeck-context>/, '').trim();

/** The parts of the answer to a request body. */
export function answerTo({ contents = [], tools = [] }) {
  if (tools.length === 0) return text('stand-in');
  // agy sends the result of a tool with the role `model` too.
  const isAnswer = ({ role, parts = [] }) => role === 'model' && !parts.some(({ functionResponse }) => functionResponse);
  const newParts = contents.slice(contents.findLastIndex(isAnswer) + 1).flatMap(({ parts }) => parts ?? []);

  const result = newParts.findLast(({ functionResponse }) => functionResponse)?.functionResponse;
  if (result) return text(`mock-reply:answered ${result.response?.output ?? JSON.stringify(result.response)}`);

  // After a resume agy can add a note of its own behind the words of the user.
  const words = newParts.map(wordsOf).findLast((value) => value !== undefined) ?? 'no words of the user';
  if (/^ask me/i.test(words)) return call('ask_question', { questions: [{ question: QUESTION, options: ['Red', 'Blue'], is_multi_select: false }] });
  if (/^run a command/i.test(words)) return call('run_command', { CommandLine: `echo mock-output > ${COMMAND_FILE}`, WaitMsBeforeAsync: 5000, toolSummary: 'Run' });
  return text(`mock-reply:${words}`);
}

/** Start it on 127.0.0.1. `received` keeps the path and the body of every request, and `onAnswer` hears of each answer. */
export async function startStandInGemini(port = 0, onAnswer = () => {}) {
  const received = [];
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    let body = {};
    try { body = JSON.parse(raw); } catch { /* a request without a body */ }
    received.push({ method: request.method, path: request.url, body });

    const generates = /:(streamGenerateContent|generateContent)\b/.exec(request.url)?.[1];
    if (!generates) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ models: [{ name: 'models/gemini-3-flash-preview' }] }));
      return;
    }
    const parts = answerTo(body);
    onAnswer({ path: request.url, last: body.contents?.at(-1), parts });
    const answer = JSON.stringify({
      candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      modelVersion: 'stand-in',
    });
    const stream = generates === 'streamGenerateContent';
    response.writeHead(200, { 'content-type': stream ? 'text/event-stream' : 'application/json' });
    response.end(stream ? `data: ${answer}\n\n` : answer);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return { url: `http://127.0.0.1:${server.address().port}`, received, close: () => server.close() };
}

/**
 * Answers for oauth2.googleapis.com, where `agy login --status` renews the token before it says "signed in".
 * It works only in the container of the trial, which sends that one name to 127.0.0.1 and lets agy trust
 * the certificate in `folder`.
 */
export async function startStandInTokens(folder) {
  const server = createTlsServer({ key: readFileSync(join(folder, 'key.pem')), cert: readFileSync(join(folder, 'cert.pem')) }, (request, response) => {
    request.resume();
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ access_token: 'made-up', expires_in: 3600, token_type: 'Bearer' }));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(443, '127.0.0.1', resolve);
  });
}
