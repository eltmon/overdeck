#!/usr/bin/env node
// Turns docs/legal/privacy.md and docs/legal/terms.md into the body of the pages on overdeck.ai, and
// compares a served page with the text (PAN-7694, D-3). The pages live in eltmon/overdeck-landing.
//
//   node scripts/render-legal.mjs [--draft] <file>                 prints the HTML
//   node scripts/render-legal.mjs [--draft] --check <url> <file>   exits 1 when the page differs
//
// The allowed Markdown is small on purpose: one "# " title (left out), "## " headings, one-line
// paragraphs, one-line "- " bullets, [text](https://…) and **bold**. Anything else throws, and so do
// an em or en dash (the site build refuses them) and, without --draft, the draft line and an open {{value}}.
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export const DRAFT_LINE = 'Draft. Not in force until it is published on overdeck.ai.';

const ID_COMMENT = /\s*<!-- ([PT]\d+) -->$/;
const INLINE = /\*\*([^*]+)\*\*|\[([^\][]+)\]\((https:\/\/[^\s()]+)\)/g;
const OTHER_BLOCK = /^(?:#|>|\||[*+] |\d+[.)] |```|~~~|---|===|\s)/;
const OTHER_INLINE = /[`*[\]]|<!--|-->|(?:^|\W)_[^_]+_(?:\W|$)/;

/** The headings and text blocks of a legal text, in order. `id` is null for headings, the draft line, and a block without one. */
export function parseLegal(markdown) {
  const blocks = [];
  let open = false;
  for (const [index, line] of markdown.split('\n').entries()) {
    const at = `line ${index + 1}`;
    if (line.trim() === '') {
      open = false;
      continue;
    }
    if (/[\u2013\u2014]/.test(line)) throw new Error(`${at}: em or en dash: ${line}`);
    if (line.startsWith('# ') && blocks.length === 0) continue;
    if (line.startsWith('## ')) {
      blocks.push({ kind: 'heading', id: null, text: line.slice(3).trim(), at });
      open = false;
      continue;
    }
    const id = ID_COMMENT.exec(line)?.[1] ?? null;
    const body = line.replace(ID_COMMENT, '');
    const kind = body.startsWith('- ') ? 'item' : 'paragraph';
    const text = kind === 'item' ? body.slice(2) : body;
    if (OTHER_BLOCK.test(text)) throw new Error(`${at}: unsupported Markdown: ${line}`);
    if (open && (kind === 'paragraph' || blocks.at(-1).kind === 'paragraph')) throw new Error(`${at}: a block is one line, with an empty line before it: ${line}`);
    blocks.push({ kind, id, text, at });
    open = true;
  }
  return blocks;
}

const escapeHtml = (text) => text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

function inline(text, at) {
  const plain = (part) => {
    if (OTHER_INLINE.test(part)) throw new Error(`${at}: unsupported Markdown: ${text}`);
    return escapeHtml(part);
  };
  let out = '';
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    out += plain(text.slice(last, m.index));
    out += m[1] !== undefined ? `<strong>${plain(m[1])}</strong>` : `<a href="${escapeHtml(m[3])}">${plain(m[2])}</a>`;
    last = m.index + m[0].length;
  }
  return out + plain(text.slice(last));
}

/** One HTML string per block; list tags stand alone. */
function renderBlocks(markdown, { draft = false } = {}) {
  const out = [];
  let inList = false;
  for (const { kind, text, at } of parseLegal(markdown)) {
    if (!draft && (text === DRAFT_LINE || /\{\{|\}\}/.test(text))) throw new Error(`${at}: not ready to publish: ${text}`);
    if ((kind === 'item') !== inList) {
      out.push(inList ? '</ul>' : '<ul>');
      inList = !inList;
    }
    const tag = { heading: 'h2', item: 'li', paragraph: 'p' }[kind];
    out.push(`<${tag}>${inline(text, at)}</${tag}>`);
  }
  if (inList) out.push('</ul>');
  return out;
}

export function renderLegal(markdown, options) {
  return `${renderBlocks(markdown, options).join('\n')}\n`;
}

const collapse = (html) => html.replace(/\s+/g, ' ').replace(/> </g, '><');

/** Null when one element of the served page holds the whole text and nothing else; otherwise what differs first. */
export async function checkLegal(url, markdown, options) {
  const res = await fetch(url);
  if (res.status !== 200) return `${url} answered ${res.status}`;
  const page = collapse(await res.text());
  const blocks = renderBlocks(markdown, options).map(collapse);
  const whole = blocks.join('');
  const start = page.indexOf(whole);
  if (start !== -1) {
    const container = /<(div|main|article|section)(?: [^>]*)?>$/.exec(page.slice(0, start))?.[1];
    if (container && page.startsWith(`</${container}>`, start + whole.length)) return null;
    return `${url} has other text before or after the legal text`;
  }
  let from = 0;
  for (const block of blocks) {
    const found = page.indexOf(block, from);
    if (found === -1) return `missing on ${url}: ${block}`;
    from = found + block.length;
  }
  return `${url} has other text between the blocks`;
}

async function main(argv) {
  const args = argv.filter((arg) => arg !== '--draft');
  const options = { draft: args.length !== argv.length };
  const check = args[0] === '--check';
  const [url, file] = check ? args.slice(1) : [null, args[0]];
  if (file === undefined || args.length !== (check ? 3 : 1)) throw new Error('usage: render-legal.mjs [--draft] [--check <url>] <file>');
  const markdown = await readFile(file, 'utf8');
  if (!check) return void process.stdout.write(renderLegal(markdown, options));
  const difference = await checkLegal(url, markdown, options);
  if (difference !== null) throw new Error(difference);
  console.log(`ok ${url} equals ${file}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
