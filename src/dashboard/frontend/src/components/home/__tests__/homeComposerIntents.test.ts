import { describe, expect, it } from 'vitest';

import {
  homeEditorHint,
  homeRouteKeycap,
  homeSendRoutes,
  homeWhere,
  HOME_TALK_LINK,
  seedDiscussPrompt,
} from '../homeComposerIntents';

// PAN-6032 (WI-10): these replace the removed Launcher intent-order cases.
describe('homeSendRoutes, replacing the Launcher intent order', () => {
  it('without Codex the order is conversation, talk, terminal', () => {
    const routes = homeSendRoutes({ where: 'in overdeck', codexAvailable: false, harness: 'claude-code', platform: 'other' });
    expect(routes.map((r) => r.id)).toEqual(['conversation', 'talk', 'terminal']);
    expect(routes[0]).toMatchObject({ label: 'Start a conversation', keycap: '↵' });
    expect(routes[2]).toMatchObject({ label: 'Run in a terminal', keycap: 'Ctrl ↵' });
  });

  it('codex row appears only when available and not the default', () => {
    const withCodex = homeSendRoutes({ where: 'in x', codexAvailable: true, harness: 'claude-code', platform: 'mac' });
    expect(withCodex.at(-1)).toMatchObject({ id: 'codex', label: 'Ask Codex', keycap: '⌘⇧↵' });

    const unavailable = homeSendRoutes({ where: 'in x', codexAvailable: false, harness: 'claude-code' });
    expect(unavailable.some((r) => r.id === 'codex')).toBe(false);

    const alreadyCodex = homeSendRoutes({ where: 'in x', codexAvailable: true, harness: 'codex' });
    expect(alreadyCodex.some((r) => r.id === 'codex')).toBe(false);
  });

  it('talk row is offered in both modes, with no keycap (D-3)', () => {
    const routes = homeSendRoutes({ where: 'in x', codexAvailable: false, harness: 'claude-code' });
    expect(routes[1]).toMatchObject({ id: 'talk', label: 'Talk it through first' });
    expect(routes[1]?.keycap).toBeUndefined();
  });

  it('unresolved harness still offers the conversation row first, and codex when available', () => {
    const routes = homeSendRoutes({ where: 'in x', codexAvailable: true });
    expect(routes[0]).toMatchObject({ id: 'conversation', label: 'Start a conversation' });
    expect(routes.some((r) => r.id === 'codex')).toBe(true);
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

  it('homeEditorHint names the triggers that work: @ files only inside a project (PAN-6034 FR-15)', () => {
    expect(homeEditorHint(true)).toBe('Ask anything, or describe what to build. @ files, $ skills, / commands');
    expect(homeEditorHint(false)).toBe('Ask anything, or describe what to build. $ skills, / commands');
    expect(homeEditorHint(false, 'pi')).toBe('Ask anything, or describe what to build. / commands');
  });

  it('HOME_TALK_LINK is the hint-line link text', () => {
    expect(HOME_TALK_LINK).toBe('Not sure yet? Talk it through first');
  });
});

// PAN-6034 FR-4: a terminal can't read attachments.
describe('homeSendRoutes with attachments', () => {
  it('sets the terminal subtitle while attachments are attached', () => {
    const terminal = (attachments: number) => homeSendRoutes({ where: 'in overdeck', codexAvailable: false, attachments }).find((r) => r.id === 'terminal');
    expect(terminal(1)?.sub).toBe("A terminal can't read attachments, so they are left out");
    expect(terminal(0)?.sub).toBe('Runs the text as a command in overdeck');
  });
});

// PAN-6034 FR-9, FR-10: picked skills in the route subtitles.
describe('homeSendRoutes with picked skills', () => {
  const routes = (attachments = 0) => homeSendRoutes({ where: 'in overdeck', codexAvailable: true, harness: 'claude-code', attachments, pickedSkills: ['bug-fix', 'docx'], skillForm: 'slash' });

  it('says how Codex receives the picked skills', () => {
    expect(routes().find((r) => r.id === 'codex')?.sub).toBe('Sends /bug-fix /docx as $bug-fix $docx');
  });

  it('says skills only run in a conversation, unless attachments take the terminal subtitle', () => {
    expect(routes().find((r) => r.id === 'terminal')?.sub).toBe('Skills only run in a conversation');
    expect(routes(1).find((r) => r.id === 'terminal')?.sub).toBe("A terminal can't read attachments, so they are left out");
  });
});
