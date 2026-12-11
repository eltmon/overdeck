import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { SHARED_MCP_URL } from '../../../packages/contracts/src/mcp-relay.ts';
import { LEVEL_SCOPES } from '../../../src/lib/mcp/oauth-flow.js';
import { ALL_TOOLS } from '../../../src/lib/mcp/server.js';

// PAN-6244 WI-3: the Agent Plugins package for OpenAI's plugin directory (ChatGPT and Codex).
// Limits come from OpenAI's plugin pages, read 2026-12-07 (PRD "CP-M result").
const PACKAGE_DIR = fileURLToPath(new URL('../../../integrations/chatgpt/', import.meta.url));
const read = (file: string) => readFileSync(new URL(`../../../integrations/chatgpt/${file}`, import.meta.url), 'utf-8');

type Json = Record<string, unknown>;
const plugin = JSON.parse(read('plugin.json')) as Json;
const mcp = JSON.parse(read('mcp.json')) as Json;
const openai = (plugin['extensions'] as Json)['com.openai'] as Json;
const iface = openai['interface'] as Json;
const testCases = (openai['review'] as Json)['test_cases'] as { positive: Json[]; negative: Json[] };

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const FORBIDDEN_KEYS = ['test_credentials', 'reviewer_instructions', 'clientSecret', 'demo_recording_url'];

function keysOf(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) for (const item of value) keysOf(item, out);
  else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      out.push(key);
      keysOf(child, out);
    }
  }
  return out;
}

function packageFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'dist') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...packageFiles(path));
    else files.push(path);
  }
  return files;
}

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const [r, g, b] = channels.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

describe('integrations/chatgpt manifest (PAN-6244)', () => {
  it('mcp.json declares one streamable-http server at the shared address with OAuth and DCR, and no headers', () => {
    expect(mcp['$schema']).toBe('https://agent-plugins.org/schemas/1.0.0/mcp.schema.json');
    const servers = mcp['mcpServers'] as Record<string, Json>;
    expect(Object.keys(servers)).toEqual(['overdeck']);
    const server = servers['overdeck']!;
    expect(server['type']).toBe('streamable-http');
    expect(server['url']).toBe(SHARED_MCP_URL);
    expect(server).not.toHaveProperty('headers');
    expect(((server['extensions'] as Json)['com.openai'] as Json)['auth']).toEqual({ type: 'oauth', client: { mode: 'dcr' } });
  });

  it('plugin.json follows the Agent Plugins schema and keeps the listing fields inside OpenAI limits', () => {
    expect(plugin['$schema']).toBe('https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
    expect(plugin['name']).toMatch(/^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/);
    expect(plugin['version']).toMatch(/^\d+\.\d+\.\d+$/);
    expect(plugin).not.toHaveProperty('skills');
    expect(plugin).not.toHaveProperty('mcpServers');

    const text = (key: string) => iface[key] as string;
    for (const [key, max] of [['displayName', 30], ['shortDescription', 30], ['longDescription', 4000], ['developerName', 80]] as const) {
      expect(text(key).length, key).toBeGreaterThanOrEqual(1);
      expect(text(key).length, key).toBeLessThanOrEqual(max);
    }
    for (const key of ['websiteURL', 'supportURL', 'privacyPolicyURL', 'termsOfServiceURL']) {
      expect(text(key), key).toMatch(/^https:\/\//);
      expect(text(key).length, key).toBeLessThanOrEqual(1024);
    }
    const prompts = iface['defaultPrompt'] as string[];
    expect(prompts.length).toBeLessThanOrEqual(3);
    expect(new Set(prompts).size).toBe(prompts.length);
    for (const prompt of prompts) expect(prompt.length, prompt).toBeLessThanOrEqual(128);
    expect(Array.isArray(iface['capabilities'])).toBe(true);
    expect(text('longDescription')).toContain('overdeck.ai can read the MCP traffic');
    expect(text('longDescription')).toContain('mcp.overdeck.ai');
  });

  it('brandColor is #RRGGBB with at least 2:1 contrast against white', () => {
    const color = iface['brandColor'] as string;
    expect(color).toMatch(/^#[0-9a-fA-F]{6}$/);
    expect(1.05 / (luminance(color) + 0.05)).toBeGreaterThanOrEqual(2);
  });

  it('has 5 positive and 3 negative test cases whose tools exist and are callable at the message level', () => {
    expect(testCases.positive).toHaveLength(5);
    expect(testCases.negative).toHaveLength(3);
    for (const entry of testCases.positive) {
      for (const key of ['description', 'prompt', 'tools_triggered', 'expected_behavior']) {
        expect(typeof entry[key] === 'string' && (entry[key] as string).trim().length > 0, key).toBe(true);
      }
    }
    for (const entry of testCases.negative) {
      for (const key of ['description', 'prompt']) {
        expect(typeof entry[key] === 'string' && (entry[key] as string).trim().length > 0, key).toBe(true);
      }
    }
    const prompts = testCases.positive.map((entry) => entry['prompt']);
    expect(new Set(prompts).size).toBe(prompts.length);

    const messageScopes: readonly string[] = LEVEL_SCOPES.message;
    for (const entry of testCases.positive) {
      for (const name of (entry['tools_triggered'] as string).split(',').map((n) => n.trim())) {
        const tool = ALL_TOOLS.find((t) => t.name === name);
        expect(tool, name).toBeDefined();
        expect(tool!.audience, name).toBe('any');
        expect(messageScopes, name).toContain(tool!.scope);
      }
    }
  });

  it('logo and composerIcon name a square SVG of at least 48×48 under 5 MiB', () => {
    expect(iface['logo']).toBe('./assets/logo.svg');
    expect(iface['composerIcon']).toBe('./assets/logo.svg');
    const svg = read('assets/logo.svg');
    const match = svg.match(/viewBox="0 0 (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)"/);
    expect(match).not.toBeNull();
    const [width, height] = [Number(match![1]), Number(match![2])];
    expect(width).toBe(height);
    expect(width).toBeGreaterThanOrEqual(48);
    expect(statSync(join(PACKAGE_DIR, 'assets', 'logo.svg')).size).toBeLessThanOrEqual(5 * 1024 * 1024);
  });

  it('carries no reviewer secrets, demo URL or email address', () => {
    for (const [name, json] of [['plugin.json', plugin], ['mcp.json', mcp]] as const) {
      const keys = keysOf(json);
      for (const key of FORBIDDEN_KEYS) expect(keys, `${name}: ${key}`).not.toContain(key);
    }
    for (const file of packageFiles(PACKAGE_DIR).filter((path) => path.endsWith('.json'))) {
      expect(readFileSync(file, 'utf-8'), file).not.toMatch(EMAIL);
    }
  });
});
