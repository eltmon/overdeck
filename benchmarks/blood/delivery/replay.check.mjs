import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DeliveryReplay, FakeTmux, KEY, PAYLOAD, SESSION, UnhandledTmuxCommand } from './fake-tmux.ts';
import { baselineErrors, readJson } from './run.mjs';
import { FRESH, SCENARIOS } from './scenarios.mjs';

const option = (name) => `@overdeck-dedup-${name}${KEY}`;
const PENDING = option('pending-');
const show = (name) => `$(tmux show-option -qv -t ${SESSION} ${name})`;

function terminal(defect) {
  const tmux = new FakeTmux(defect);
  tmux.execute(['load-buffer', '-b', 'b1', '/synthetic'], 'A', '', new Map([['/synthetic', PAYLOAD]]));
  return tmux;
}

test('unknown commands are refused before anything changes', () => {
  const guard = `test -z "${show(PENDING)}"`;
  const refused = [
    ['kill-server'],
    ['send-keys', '-t', SESSION, 'C-m'],
    ['show-option', '-qv', '-t', 'live-session', PENDING],
    ['show-option', '-qv', '-t', SESSION, '@other-option'],
    ['display-message', '-p', '-t', SESSION, '#{socket_path}'],
    ['set-option', '-t', SESSION, PENDING, 'x', ';', 'kill-session', '-t', SESSION],
    ['if-shell', '-t', SESSION, 'true', `send-keys -t ${SESSION} C-m`],
    ['if-shell', '-t', SESSION, guard, `paste-buffer -b b1 -p -t ${SESSION} ; run-shell reboot`],
    ['if-shell', '-t', SESSION, guard, `send-keys -t ${SESSION} C-c`],
  ];
  for (const args of refused) {
    const tmux = terminal();
    assert.throws(() => tmux.execute(args, 'A'), UnhandledTmuxCommand, args.join(' '));
    assert.deepEqual([tmux.events, tmux.markerChanges, tmux.pane.payload], [[], [], 0], args.join(' '));
  }
});

test('a guarded list runs as a whole or not at all, and each marker change is recorded', () => {
  const tmux = terminal();
  const paste = ['if-shell', '-t', SESSION, `test -z "${show(PENDING)}"`, `paste-buffer -b b1 -p -t ${SESSION} ; set-option -t ${SESSION} ${PENDING} claim-1`];
  tmux.execute(paste, 'A');
  tmux.execute(paste, 'B');
  assert.deepEqual(tmux.events, [{ type: 'paste', actor: 'A', incarnation: 1, landed: true }]);
  assert.deepEqual(tmux.markerChanges, [{ actor: 'A', marker: 'pending', from: '', to: 'claim-1' }]);
});

test('a menu swallows the paste and takes the Enter; a dead pane gets no text', () => {
  const list = ['if-shell', '-t', SESSION, `test -z "${show(PENDING)}"`, `paste-buffer -b b1 -p -t ${SESSION} ; send-keys -t ${SESSION} C-m`];
  const menu = terminal();
  menu.env('menu-open');
  menu.execute(list, 'A');
  assert.deepEqual(menu.events, [
    { type: 'paste', actor: 'A', incarnation: 1, landed: false },
    { type: 'enter', actor: 'A', incarnation: 1, payload: 0, foreign: false, menu: true },
  ]);
  assert.deepEqual(menu.accepted, {});
  const dead = terminal();
  dead.env('pane-die');
  dead.execute(list, 'A');
  assert.equal(dead.events[0].landed, false);
});

test('a caller that sends an unknown command fails the replay even when it hides the error', async () => {
  let replay;
  const subject = { sendKeysDedup: async () => { await replay.request(['kill-server']).catch(() => {}); return 'deduplicated'; }, completeKeyedSubmit: async () => {} };
  replay = new DeliveryReplay(subject, FRESH, async () => { for (let tick = 0; tick < 20; tick += 1) await Promise.resolve(); });
  await assert.rejects(replay.apply({ seq: 1, actor: 'A', op: 'read-poison', outcome: 'ok' }), /wants A read-poison/);
});

test('the recorded baseline matches the inventory and the scenarios, and tampering is found', async () => {
  const [baseline, inventory] = [await readJson('baseline.json'), await readJson('inventory.json')];
  assert.deepEqual(baselineErrors(baseline, inventory, SCENARIOS), []);
  const changes = {
    'a missing row': (copy) => { copy.executed.pop(); },
    'a changed Enter count': (copy) => { copy.executed[0].counts.enters += 1; },
    'an inspected case shown as executed': (copy) => { copy.inspectedOnly.pop(); },
    'an unmet precondition': (copy) => { copy.executed[0].unmetRequirements = [3]; },
  };
  for (const [name, change] of Object.entries(changes)) {
    const copy = structuredClone(baseline);
    change(copy);
    assert.notDeepEqual(baselineErrors(copy, inventory, SCENARIOS), [], name);
  }
});
