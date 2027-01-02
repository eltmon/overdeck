/** PAN-7924: the guard that keeps green for an outcome, so that a running state shows in blue. */
import { describe, expect, it } from 'vitest';

import { findRunningGreen } from '../../../scripts/lint-running-color.mjs';

describe('findRunningGreen in TypeScript', () => {
  it.each([
    ['the value of a key', "const DOT = { running: 'bg-success' };"],
    ['a key with a color inside an object', "const STATE = { 'in-progress': { color: 'text-emerald-500', label: 'Running' } };"],
    ['a token in the value of a key', "const COLOR = { live: 'var(--success)' };"],
    ['the done token', "const COLOR = { working: 'var(--state-done)' };"],
    ['a case', "switch (state) { case 'busy': return 'text-green-500'; default: return ''; }"],
    ['a case that falls through', "switch (state) { case 'online': case 'done': return 'text-success'; default: return ''; }"],
    ['the true side of a comparison', "const c = status === 'active' ? 'bg-success' : 'bg-muted';"],
    ['a comparison in an if', "if (status === 'thinking') { return 'bg-success'; }"],
    ['a comparison before JSX', "{status === 'running' && <i className=\"bg-success\" />}"],
    ['a condition by name', "const c = isRunning ? 'bg-success' : 'bg-muted';"],
    ['a condition on an object', "const c = status?.isRunning ? 'text-success' : 'text-muted-foreground';"],
    ['a template', 'const c = isLive ? `dot ${size} bg-success` : size;'],
  ])('counts %s', (_name, source) => {
    expect(findRunningGreen(source)).toHaveLength(1);
  });

  it.each([
    ['blue for a running state', "const DOT = { running: 'bg-info', working: 'var(--state-live)' };"],
    ['green for an outcome', "const DOT = { done: 'bg-success', merged: 'text-state-done' };"],
    ['the false side of a comparison', "const c = status === 'running' ? 'bg-info' : 'bg-success';"],
    ['a comparison with an outcome', "const c = status === 'passed' ? 'text-success' : 'text-info';"],
    ['a word that only contains the name of a color', "const c = isRunning ? 'unsuccessful evergreen' : '';"],
    ['a text that is compared', "const c = isRunning ? kind === 'success' : false;"],
    ['a comment', "// running is 'bg-success'\nconst a = 1;"],
  ])('leaves out %s', (_name, source) => {
    expect(findRunningGreen(source)).toEqual([]);
  });

  it('names the line', () => {
    expect(findRunningGreen("const DOT = {\n  idle: 'bg-muted',\n  running: 'bg-success',\n};")).toEqual([{ text: 'bg-success', line: 3 }]);
  });
});

describe('findRunningGreen in CSS', () => {
  const find = (source: string) => findRunningGreen(source, 'file.css');

  it.each([
    ['a class', '.statusRunning { background: var(--success); }'],
    ['an attribute', '.dot[data-state="in-progress"] { color: var(--state-done); }'],
    ['a rule in a media query', '@media (hover: hover) { .is-live:hover { border-color: green; } }'],
  ])('counts %s', (_name, source) => {
    expect(find(source)).toHaveLength(1);
  });

  it.each([
    ['a selected tab', '.tabActive { color: var(--success); }'],
    ['blue for a running state', '.statusRunning { background: var(--info); }'],
    ['green for an outcome', '.statusDone { background: var(--success); }'],
    ['a name that only contains the state', '.delivery { color: var(--success); }'],
    ['a comment', '.statusRunning { /* var(--success) */ color: var(--info); }'],
  ])('leaves out %s', (_name, source) => {
    expect(find(source)).toEqual([]);
  });

  it('names the line', () => {
    expect(find('/* a\n b */\n.running {\n  margin: 0;\n  color: var(--success);\n}')).toEqual([{ text: 'color: var(--success)', line: 5 }]);
  });
});
