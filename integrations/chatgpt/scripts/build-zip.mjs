#!/usr/bin/env node
// PAN-6244 (FR-6): validate the Overdeck plugin package for OpenAI's plugin directory
// (ChatGPT and Codex) and write the ZIP the portal's Upload plugin takes.
// The ZIP holds exactly plugin.json, mcp.json, skills/overdeck/SKILL.md and the icons;
// SUBMISSION.md, README.md, CHANGELOG.md, LICENSE, scripts/ and dist/ never go in it.
// --check validates and writes nothing. --root <dir> runs against another repository
// root (tests); --out <dir> writes the ZIP there instead of integrations/chatgpt/dist.
// Node built-ins only: the CI integrations job runs with no npm install (NFR-2).
// The ZIP is deterministic (NFR-3): stored entries, fixed timestamps, sorted names.
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, normalize, resolve, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';

const USAGE = 'usage: node integrations/chatgpt/scripts/build-zip.mjs [--check] [--root <dir>] [--out <dir>]';
const PLUGIN_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';
const MCP_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json';
const SHARED_MCP_URL = 'https://mcp.overdeck.ai/mcp';
const NAME_PATTERN = /^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const FORBIDDEN_KEYS = new Set(['test_credentials', 'reviewer_instructions', 'clientSecret', 'demo_recording_url']);
const SKILL = 'skills/overdeck/SKILL.md';
const MAX_ICON_BYTES = 5 * 1024 * 1024;

function parseArgs(argv) {
  let check = false;
  let root;
  let out;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') {
      check = true;
    } else if (arg === '--root' || arg === '--out') {
      i += 1;
      if (i >= argv.length) return null;
      if (arg === '--root') root = argv[i];
      else out = argv[i];
    } else {
      return null;
    }
  }
  return { check, root, out };
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value) => typeof value === 'string' && value.trim().length > 0;

async function readJson(pkg, file, problems) {
  let text;
  try {
    text = await readFile(join(pkg, file), 'utf-8');
  } catch {
    problems.push(`${file} is missing`);
    return null;
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    problems.push(`${file} is not valid JSON: ${err.message}`);
    return null;
  }
}

function forbiddenKeys(value, file, path, problems) {
  if (Array.isArray(value)) {
    value.forEach((item, i) => forbiddenKeys(item, file, `${path}[${i}]`, problems));
  } else if (isObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      const at = path ? `${path}.${key}` : key;
      if (FORBIDDEN_KEYS.has(key)) problems.push(`${file} must not contain the key ${key} (at ${at})`);
      forbiddenKeys(child, file, at, problems);
    }
  }
}

function checkLength(value, name, min, max, problems) {
  if (typeof value !== 'string' || value.length < min || value.length > max) {
    problems.push(`plugin.json interface.${name} must be a string of ${min} to ${max} characters`);
  }
}

/** Returns the package-relative path of an icon, or null after recording why it is not usable. */
async function checkIcon(pkg, value, name, problems) {
  if (typeof value !== 'string' || !value.startsWith('./')) {
    problems.push(`plugin.json interface.${name} must be a path starting with ./`);
    return null;
  }
  const relative = normalize(value.slice(2));
  if (isAbsolute(relative) || relative === '..' || relative.startsWith(`..${sep}`) || relative.split(sep).includes('..')) {
    problems.push(`plugin.json interface.${name} must name a file inside the package: ${value}`);
    return null;
  }
  const entry = relative.split(sep).join('/');
  let info;
  try {
    info = await stat(join(pkg, relative));
  } catch {
    problems.push(`${entry} is missing (plugin.json interface.${name})`);
    return null;
  }
  if (!info.isFile()) {
    problems.push(`${entry} is not a file (plugin.json interface.${name})`);
    return null;
  }
  if (info.size > MAX_ICON_BYTES) problems.push(`${entry} is larger than 5 MiB`);
  if (entry.endsWith('.svg')) {
    const svg = await readFile(join(pkg, relative), 'utf-8');
    const match = svg.match(/viewBox="0 0 (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)"/);
    if (!match) {
      problems.push(`${entry} has no viewBox="0 0 W H"`);
    } else if (Number(match[1]) !== Number(match[2]) || Number(match[1]) < 48) {
      problems.push(`${entry} viewBox must be square and at least 48×48 (found ${match[1]}×${match[2]})`);
    }
  }
  return entry;
}

async function validate(pkg) {
  const problems = [];
  const plugin = await readJson(pkg, 'plugin.json', problems);
  const mcp = await readJson(pkg, 'mcp.json', problems);
  const icons = [];

  if (isObject(plugin)) {
    if (plugin.$schema !== PLUGIN_SCHEMA) problems.push(`plugin.json $schema must be ${PLUGIN_SCHEMA}`);
    if (typeof plugin.name !== 'string' || !NAME_PATTERN.test(plugin.name)) problems.push('plugin.json name must match the Agent Plugins name pattern');
    if (typeof plugin.version !== 'string' || !VERSION_PATTERN.test(plugin.version)) problems.push('plugin.json version must be MAJOR.MINOR.PATCH');
    for (const key of ['skills', 'mcpServers']) {
      if (key in plugin) problems.push(`plugin.json must not have a top-level ${key} key (Agent Plugins discovers it)`);
    }
    forbiddenKeys(plugin, 'plugin.json', '', problems);

    const openai = isObject(plugin.extensions) ? plugin.extensions['com.openai'] : undefined;
    const iface = isObject(openai) ? openai.interface : undefined;
    if (!isObject(iface)) {
      problems.push('plugin.json has no extensions["com.openai"].interface object');
    } else {
      checkLength(iface.displayName, 'displayName', 1, 30, problems);
      checkLength(iface.shortDescription, 'shortDescription', 1, 30, problems);
      checkLength(iface.longDescription, 'longDescription', 1, 4000, problems);
      checkLength(iface.developerName, 'developerName', 1, 80, problems);
      for (const key of ['websiteURL', 'supportURL', 'privacyPolicyURL', 'termsOfServiceURL']) {
        const url = iface[key];
        if (typeof url !== 'string' || !url.startsWith('https://') || url.length > 1024) {
          problems.push(`plugin.json interface.${key} must be an https:// URL of at most 1024 characters`);
        }
      }
      const prompts = iface.defaultPrompt;
      if (prompts !== undefined) {
        if (
          !Array.isArray(prompts) ||
          prompts.length > 3 ||
          new Set(prompts).size !== prompts.length ||
          !prompts.every((p) => typeof p === 'string' && p.length > 0 && p.length <= 128)
        ) {
          problems.push('plugin.json interface.defaultPrompt must be at most 3 unique strings of at most 128 characters');
        }
      }
      if (typeof iface.brandColor !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(iface.brandColor)) {
        problems.push('plugin.json interface.brandColor must be #RRGGBB');
      }
      for (const name of ['logo', 'composerIcon']) {
        const entry = await checkIcon(pkg, iface[name], name, problems);
        if (entry) icons.push(entry);
      }
    }

    const cases = isObject(openai) && isObject(openai.review) ? openai.review.test_cases : undefined;
    if (!isObject(cases)) {
      problems.push('plugin.json has no extensions["com.openai"].review.test_cases object');
    } else {
      const groups = [
        ['positive', 5, ['description', 'prompt', 'tools_triggered', 'expected_behavior']],
        ['negative', 3, ['description', 'prompt']],
      ];
      for (const [group, count, fields] of groups) {
        const entries = cases[group];
        if (!Array.isArray(entries) || entries.length !== count) {
          problems.push(`plugin.json review.test_cases.${group} must have exactly ${count} entries`);
          continue;
        }
        entries.forEach((entry, i) => {
          for (const field of fields) {
            if (!isObject(entry) || !isText(entry[field])) {
              problems.push(`plugin.json review.test_cases.${group}[${i}].${field} must be a non-empty string`);
            }
          }
        });
      }
    }
  } else if (plugin !== null) {
    problems.push('plugin.json must be a JSON object');
  }

  if (isObject(mcp)) {
    if (mcp.$schema !== MCP_SCHEMA) problems.push(`mcp.json $schema must be ${MCP_SCHEMA}`);
    forbiddenKeys(mcp, 'mcp.json', '', problems);
    const servers = isObject(mcp.mcpServers) ? Object.entries(mcp.mcpServers) : [];
    if (servers.length !== 1) {
      problems.push('mcp.json must declare exactly one server under mcpServers');
    } else {
      const [name, server] = servers[0];
      if (!isObject(server)) {
        problems.push(`mcp.json server ${name} must be an object`);
      } else {
        if (server.type !== 'streamable-http') problems.push(`mcp.json server ${name} type must be streamable-http`);
        if (server.url !== SHARED_MCP_URL) problems.push(`mcp.json server ${name} url must be ${SHARED_MCP_URL}`);
        if ('headers' in server) problems.push(`mcp.json server ${name} must have no headers key (public submission rejects headers)`);
        const auth = isObject(server.extensions) && isObject(server.extensions['com.openai']) ? server.extensions['com.openai'].auth : undefined;
        if (!isObject(auth) || auth.type !== 'oauth' || !isObject(auth.client) || auth.client.mode !== 'dcr') {
          problems.push(`mcp.json server ${name} needs extensions["com.openai"].auth of type oauth with client.mode dcr`);
        }
      }
    }
  } else if (mcp !== null) {
    problems.push('mcp.json must be a JSON object');
  }

  try {
    if (!(await stat(join(pkg, ...SKILL.split('/')))).isFile()) problems.push(`${SKILL} is not a file`);
  } catch {
    problems.push(`${SKILL} is missing (run: node integrations/shared/sync-skill.mjs)`);
  }

  const entries = [...new Set(['plugin.json', 'mcp.json', SKILL, ...icons])].sort();
  return { problems, entries, version: isObject(plugin) ? plugin.version : undefined };
}

/** A ZIP of stored (uncompressed) entries with fixed timestamps, in the order given. */
function zip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of files) {
    const nameBytes = Buffer.from(name, 'utf-8');
    const crc = crc32(data) >>> 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(0, 10); // time
    local.writeUInt16LE(0x0021, 12); // date 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBytes, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4); // made by Unix, 2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x0021, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk
    central.writeUInt16LE(0, 36); // internal attributes
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38); // external attributes: regular file, 0644
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);

    offset += local.length + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, directory, end]);
}

const parsed = parseArgs(process.argv.slice(2));
if (!parsed) {
  console.error(USAGE);
  process.exitCode = 2;
} else {
  const root = parsed.root ? resolve(parsed.root) : fileURLToPath(new URL('../../..', import.meta.url));
  const pkg = join(root, 'integrations', 'chatgpt');
  const { problems, entries, version } = await validate(pkg);

  if (problems.length > 0) {
    for (const problem of problems) console.error(`✗ ${problem}`);
    process.exitCode = 1;
  } else if (parsed.check) {
    console.log(`✓ integrations/chatgpt is valid (${entries.length} files)`);
  } else {
    const files = await Promise.all(entries.map(async (name) => ({ name, data: await readFile(join(pkg, ...name.split('/'))) })));
    const out = parsed.out ? resolve(parsed.out) : join(pkg, 'dist');
    await mkdir(out, { recursive: true });
    const path = join(out, `overdeck-chatgpt-${version}.zip`);
    await writeFile(path, zip(files));
    console.log(`wrote ${path}`);
    for (const { name } of files) console.log(`  ${name}`);
  }
}
