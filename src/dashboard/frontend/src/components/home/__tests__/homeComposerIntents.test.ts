import { describe, expect, it } from 'vitest';

import {
  buildHomeIntents,
  homeEditorHint,
  homeRouteKeycap,
  homeSendRoutes,
  homeWhere,
  HOME_TALK_LINK,
  seedDiscussPrompt,
} from '../homeComposerIntents';

describe('buildHomeIntents', () => {
  it('advanced order is agent, terminal', () => {
    const intents = buildHomeIntents({ mode: 'advanced', harness: 'claude-code', codexAvailable: false });
    expect(intents.map((i) => i.kind)).toEqual(['agent', 'terminal']);
    expect(intents[0]).toMatchObject({ id: 'claude-code', agentName: 'Claude Code', keys: '↵' });
    expect(intents[1]).toMatchObject({ id: 'terminal', keys: '⌃↵' });
  });

  it('codex row appears only when available and not the default', () => {
    const withCodex = buildHomeIntents({ mode: 'advanced', harness: 'claude-code', codexAvailable: true });
    expect(withCodex.map((i) => i.id)).toEqual(['claude-code', 'terminal', 'codex']);
    expect(withCodex[2]).toMatchObject({ kind: 'agent', agentName: 'Codex', keys: '⌘⇧↵' });

    const unavailable = buildHomeIntents({ mode: 'advanced', harness: 'claude-code', codexAvailable: false });
    expect(unavailable.some((i) => i.id === 'codex')).toBe(false);

    const alreadyCodex = buildHomeIntents({ mode: 'advanced', harness: 'codex', codexAvailable: true });
    expect(alreadyCodex.some((i) => i.id === 'codex' && i !== alreadyCodex[0])).toBe(false);
    expect(alreadyCodex.filter((i) => i.id === 'codex')).toHaveLength(1);
  });

  it('talk row only in simple mode', () => {
    const simple = buildHomeIntents({ mode: 'simple', harness: 'claude-code', codexAvailable: false });
    expect(simple.at(-1)).toMatchObject({ id: 'talk', kind: 'talk' });

    const advanced = buildHomeIntents({ mode: 'advanced', harness: 'claude-code', codexAvailable: false });
    expect(advanced.some((i) => i.kind === 'talk')).toBe(false);
  });

  it('unresolved harness yields an "agent" row with no agentName', () => {
    const intents = buildHomeIntents({ mode: 'advanced', codexAvailable: false });
    expect(intents[0]).toMatchObject({ id: 'agent', kind: 'agent' });
    expect(intents[0]?.agentName).toBeUndefined();
  });
});

describe('seedDiscussPrompt', () => {
  it('keeps the discuss-first wording', () => {
    const prompt = seedDiscussPrompt('  add dark mode  ');
    expect(prompt).toContain('do not file anything yet');
    expect(prompt).toContain('add dark mode');
  });
});

describe('homeSendRoutes (PAN-6032)', () => {
  it('orders conversation, talk, terminal, codex when Codex is available', () => {
    const routes = homeSendRoutes({ where: 'in overdeck', codexAvailable: true, harness: 'claude-code', platform: 'mac' });
    expect(routes.map((r) => r.id)).toEqual(['conversation', 'talk', 'terminal', 'codex']);
    expect(routes.map((r) => r.label)).toEqual(['Start a conversation', 'Talk it through first', 'Run in a terminal', 'Ask Codex']);
    expect(routes[0].sub).toBe('Answers in overdeck');
    expect(routes[1].sub).toBe('Discuss the idea. It files an issue only when you say so.');
    expect(routes[2].sub).toBe('Runs the text as a command in overdeck');
    expect(routes[3].sub).toBe('Starts a Codex conversation instead');
  });

  it('orders conversation, talk, terminal without Codex', () => {
    const routes = homeSendRoutes({ where: 'in your home folder', codexAvailable: false, harness: 'claude-code' });
    expect(routes.map((r) => r.id)).toEqual(['conversation', 'talk', 'terminal']);
  });

  it('has no codex row when the default harness is already Codex', () => {
    const routes = homeSendRoutes({ where: 'in overdeck', codexAvailable: true, harness: 'codex' });
    expect(routes.some((r) => r.id === 'codex')).toBe(false);
  });

  it('always includes the talk row (no mode input)', () => {
    const routes = homeSendRoutes({ where: 'in overdeck', codexAvailable: false });
    expect(routes.find((r) => r.id === 'talk')).toBeDefined();
  });

  it('carries keycaps for the platform; talk has none', () => {
    const mac = homeSendRoutes({ where: 'in x', codexAvailable: true, platform: 'mac' });
    expect(mac.map((r) => r.id)).toEqual(['conversation', 'talk', 'terminal', 'codex']);
    expect(mac.map((r) => r.keycap)).toEqual(['↵', undefined, '⌘↵', '⌘⇧↵']);
    const other = homeSendRoutes({ where: 'in x', codexAvailable: true, platform: 'other' });
    expect(other.map((r) => r.keycap)).toEqual(['↵', undefined, 'Ctrl ↵', 'Ctrl ⇧ ↵']);
  });
});

describe('homeRouteKeycap (PAN-6032)', () => {
  it('maps each route on mac and other platforms', () => {
    expect(homeRouteKeycap('conversation', 'mac')).toBe('↵');
    expect(homeRouteKeycap('conversation', 'other')).toBe('↵');
    expect(homeRouteKeycap('terminal', 'mac')).toBe('⌘↵');
    expect(homeRouteKeycap('terminal', 'other')).toBe('Ctrl ↵');
    expect(homeRouteKeycap('codex', 'mac')).toBe('⌘⇧↵');
    expect(homeRouteKeycap('codex', 'other')).toBe('Ctrl ⇧ ↵');
    expect(homeRouteKeycap('talk', 'mac')).toBeUndefined();
  });
});

describe('Home composer copy (PAN-6032)', () => {
  it('homeWhere names the project or the home folder', () => {
    expect(homeWhere('overdeck')).toBe('in overdeck');
    expect(homeWhere(undefined)).toBe('in your home folder');
  });

  it('homeEditorHint offers @ files only inside a project', () => {
    expect(homeEditorHint(true)).toBe('Ask anything, or describe what to build. @ files');
    expect(homeEditorHint(false)).toBe('Ask anything, or describe what to build.');
  });

  it('HOME_TALK_LINK is the hint-line link text', () => {
    expect(HOME_TALK_LINK).toBe('Not sure yet? Talk it through first');
  });
});
