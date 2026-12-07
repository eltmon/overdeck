import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrowserStreamInput } from '@overdeck/contracts';
import { Effect, Exit, Queue, Scope } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { BrowserPasswordHostPort, ServerTab, ViewerOutput } from '../host-types.js';
import { createOsSeal } from '../passwords/os-seal.js';
import { createPasswordVaults, type BrowserPasswordVaults } from '../passwords/vaults.js';
import { PASSWORDS_REPORT_BINDING, PASSWORDS_WORLD } from '../tab-passwords.js';
import {
  hostHarness,
  settle,
  stopServerBrowser,
  type FakeCdp,
  type FakePage,
  type HostHarness,
} from './browser-host-fakes.js';

// PAN-6046 (PRD WI-10, D-6, D-7, D-8, D-10): the saved-password feature on a fake host. The vault is
// real (temp directory, in-memory master key); the page and CDP are fakes. Passwords are built at
// runtime.

const PASSWORD = ['saved', 'secret', '42'].join('-');
const TYPED = ['typed', 'secret', '7'].join('-');
const WORLD_CONTEXT = 42;
const FORM = { formSignature: 'f1', kind: 'login', usernameFieldName: 'user', passwordFieldName: 'pass', action: null };

/** The vault does real file I/O; give its promise chains a few real turns. */
const flush = async () => {
  for (let i = 0; i < 6; i += 1) {
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

let dir: string;
let vaults: BrowserPasswordVaults;
let settings: { offerToSave: boolean; fillRequiresReauth: boolean };
let ticketOk: boolean;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pan-6046-tab-'));
  const seal = createOsSeal({
    platform: 'linux',
    passwordsDir: dir,
    homeTag: 't',
    machine: 'm',
    keyProvider: () => Buffer.alloc(32, 5),
  });
  vaults = createPasswordVaults({ passwordsDir: dir, seal, machine: 'm' });
  settings = { offerToSave: true, fillRequiresReauth: false };
  ticketOk = false;
});

afterEach(async () => {
  await stopServerBrowser();
  await rm(dir, { recursive: true, force: true });
});

const port = (): BrowserPasswordHostPort => ({
  availability: () => vaults.seal.availability(),
  vaultFor: (profileId) => vaults.vaultFor(profileId),
  settings: () => settings,
  takeFillTicket: () => ticketOk,
  profileName: async () => 'Default',
});

interface Viewer {
  readonly send: (message: BrowserStreamInput) => Promise<void>;
  readonly drain: () => Promise<ViewerOutput[]>;
}

async function setup(harness: HostHarness = hostHarness({ deps: { passwords: port() } })) {
  const host = await harness.host();
  const snapshot = await Effect.runPromise(
    host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://a.test/login' }),
  );
  const page: FakePage = harness.context.pagesOpened.at(-1)!;
  page.load('https://a.test/login', 'Login');
  await settle();
  const cdp: FakeCdp = harness.context.cdps.get(page)!;
  const fills: unknown[] = [];
  cdp.reply = (method, params) => {
    const p = params as
      { worldName?: string; functionDeclaration?: string; arguments?: { value: unknown }[] } | undefined;
    if (method === 'Page.createIsolatedWorld' && p?.worldName === PASSWORDS_WORLD)
      return { executionContextId: WORLD_CONTEXT };
    if (method === 'Runtime.callFunctionOn' && p?.functionDeclaration?.includes('.fill(')) {
      const request = p.arguments?.[0]?.value as { requestId: string };
      fills.push(request);
      queueMicrotask(() => report('fillResult', { requestId: request.requestId, ok: true }));
      return {};
    }
    return undefined;
  };
  // A new document: the context resolved at install (before this reply existed) is dropped (H-3).
  page.load('https://a.test/login', 'Login');
  await settle();
  const report = (kind: string, payload: unknown, executionContextId = WORLD_CONTEXT) =>
    cdp.emit('Runtime.bindingCalled', {
      name: PASSWORDS_REPORT_BINDING,
      payload: JSON.stringify({ kind, payload }),
      executionContextId,
    });
  const scope = await Effect.runPromise(Scope.make());
  const outputs: ViewerOutput[] = [];
  const attach = async (person: boolean): Promise<Viewer> => {
    const viewer = await Effect.runPromise(
      host
        .attachViewer({ tabId: snapshot.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70, person })
        .pipe(Scope.provide(scope)),
    );
    await settle();
    return {
      send: async (message) => {
        await Effect.runPromise(viewer.input(message));
        await flush();
      },
      drain: async () => {
        const drained = (await Effect.runPromise(Queue.clear(viewer.output))).filter(
          (output) => output.type !== 'frame',
        );
        outputs.push(...drained);
        return drained;
      },
    };
  };
  const withTab = <A>(work: (tab: ServerTab) => A) =>
    Effect.runPromise(host.withLiveTab(snapshot.tabId, async (tab) => work(tab)));
  /** A typed login submitted and then gone (Orca's same-document success). */
  const login = async (username = 'ada', password = TYPED, contextId = WORLD_CONTEXT) => {
    const capture = { ...FORM, username, password, newPassword: null };
    report('typed', capture, contextId);
    report('submitted', { ...capture, source: 'submit' }, contextId);
    await flush();
    report('formGone', { formSignature: 'f1' }, contextId);
    await flush();
  };
  return {
    cdp,
    page,
    fills,
    report,
    attach,
    withTab,
    login,
    outputs,
    tabId: snapshot.tabId,
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
}

const ofType = <T extends ViewerOutput['type']>(outputs: ViewerOutput[], type: T) =>
  outputs.filter((output): output is Extract<ViewerOutput, { type: T }> => output.type === type);

describe('tab passwords: install', () => {
  it('installs the world-scoped binding and the detector in the overdeck-passwords world', async () => {
    const { cdp, close } = await setup();
    const sent = cdp.sent.map((entry) => ({ method: entry.method, params: entry.params as Record<string, unknown> }));
    expect(sent).toContainEqual({
      method: 'Runtime.addBinding',
      params: { name: PASSWORDS_REPORT_BINDING, executionContextName: PASSWORDS_WORLD },
    });
    const script = sent.find(
      (entry) => entry.method === 'Page.addScriptToEvaluateOnNewDocument' && entry.params.worldName === PASSWORDS_WORLD,
    );
    expect(script?.params.runImmediately).toBe(true);
    expect(String(script?.params.source)).toContain('__overdeckPasswordsReport');
    await close();
  });

  it('installs nothing without a password port', async () => {
    const { cdp, close } = await setup(hostHarness());
    expect(
      cdp.sent.some((entry) => (entry.params as { worldName?: string } | undefined)?.worldName === PASSWORDS_WORLD),
    ).toBe(false);
    await close();
  });
});

describe('tab passwords: save prompt', () => {
  it('ignores reports from any context but the main frame world', async () => {
    const { attach, login, close } = await setup();
    const controller = await attach(true);
    await controller.drain();
    await login('ada', TYPED, 99);
    expect(ofType(await controller.drain(), 'passwordSavePrompt')).toEqual([]);
    await close();
  });

  it('offers nothing for a login typed while an agent leads the tab', async () => {
    const { attach, login, withTab, close } = await setup();
    const person = await attach(true);
    await person.send({ type: 'releaseControl' });
    await withTab((tab) => tab.control.setAgent({ id: 'agent-1', label: 'Agent' }));
    await settle();
    await person.drain();
    await login();
    expect(ofType(await person.drain(), 'passwordSavePrompt')).toEqual([]);
    await close();
  });

  it("offers a person controller's login to person viewers only, and only the controller may answer", async () => {
    const { attach, login, close } = await setup();
    const controller = await attach(true);
    const agentViewer = await attach(false);
    const watcher = await attach(true);
    for (const viewer of [controller, agentViewer, watcher]) await viewer.drain();
    await login();
    const [prompt] = ofType(await controller.drain(), 'passwordSavePrompt');
    expect(prompt?.prompt).toMatchObject({
      origin: 'https://a.test',
      username: 'ada',
      mode: 'save',
      profileName: 'Default',
    });
    expect(ofType(await watcher.drain(), 'passwordSavePrompt')).toHaveLength(1);
    expect(ofType(await agentViewer.drain(), 'passwordSavePrompt')).toEqual([]);

    const promptId = prompt!.prompt!.promptId;
    await watcher.send({ type: 'passwordSaveAnswer', promptId, action: 'save' });
    const before = await vaults.vaultFor('default')!.list();
    expect(before.ok && before.value.entries).toEqual([]);

    await controller.send({ type: 'passwordSaveAnswer', promptId, action: 'save', username: ' ada.l ' });
    await settle();
    const after = await vaults.vaultFor('default')!.list();
    expect(after.ok && after.value.entries.map((entry) => [entry.origin, entry.username])).toEqual([
      ['https://a.test', 'ada.l'],
    ]);
    expect(ofType(await watcher.drain(), 'passwordSavePrompt')).toEqual([{ type: 'passwordSavePrompt', prompt: null }]);
    await close();
  });

  it('keeps a dismissed prompt for the key icon, re-sends it on attach, and Never stops future offers', async () => {
    const { attach, login, close } = await setup();
    const controller = await attach(true);
    await controller.drain();
    await login();
    const promptId = ofType(await controller.drain(), 'passwordSavePrompt')[0]!.prompt!.promptId;
    await controller.send({ type: 'passwordSaveAnswer', promptId, action: 'dismiss' });
    expect(ofType(await controller.drain(), 'passwordSavePrompt')).toEqual([]);
    const late = await attach(true);
    expect(ofType(await late.drain(), 'passwordSavePrompt')[0]?.prompt?.promptId).toBe(promptId);

    await controller.send({ type: 'passwordSaveAnswer', promptId, action: 'never' });
    await settle();
    expect(await vaults.vaultFor('default')!.isNever('https://a.test')).toEqual({ ok: true, value: true });
    await controller.drain();
    await login();
    expect(ofType(await controller.drain(), 'passwordSavePrompt')).toEqual([]);
    await close();
  });

  it('offers nothing when "Offer to save passwords" is off', async () => {
    const { attach, login, close } = await setup();
    settings = { ...settings, offerToSave: false };
    const controller = await attach(true);
    await controller.drain();
    await login();
    expect(ofType(await controller.drain(), 'passwordSavePrompt')).toEqual([]);
    await close();
  });
});

describe('tab passwords: fill', () => {
  const focus = {
    fieldToken: 'tok-1',
    formSignature: 'f1',
    role: 'password',
    rect: { x: 10, y: 20, width: 200, height: 30 },
    viewportWidth: 1280,
  };

  async function withSaved() {
    const ctx = await setup();
    const added = await vaults
      .vaultFor('default')!
      .add({ origin: 'https://a.test', username: 'ada', password: PASSWORD });
    const entryId = added.ok ? added.value.entry.id : '';
    const controller = await ctx.attach(true);
    await controller.drain();
    ctx.report('fieldFocused', focus);
    await flush();
    return { ...ctx, controller, entryId };
  }

  it('shows the matching logins to the controller and fills the chosen one', async () => {
    const { controller, entryId, fills, close } = await withSaved();
    const [field] = ofType(await controller.drain(), 'passwordField');
    expect(field?.field).toEqual({
      fieldToken: 'tok-1',
      role: 'password',
      rect: focus.rect,
      suggestions: [{ entryId, username: 'ada', origin: 'https://a.test', exactOrigin: true }],
    });
    await controller.send({ type: 'passwordFill', requestId: 'r1', fieldToken: 'tok-1', entryId });
    await settle();
    expect(fills).toHaveLength(1);
    expect(ofType(await controller.drain(), 'passwordFillResult')).toEqual([
      { type: 'passwordFillResult', requestId: 'r1', ok: true },
    ]);
    const used = await vaults.vaultFor('default')!.get(entryId);
    expect(used.ok && used.value.lastUsedAt).not.toBeNull();
    await close();
  });

  it('refuses a fill after the page moved to another origin, without calling the page', async () => {
    const { controller, entryId, fills, page, close } = await withSaved();
    await controller.drain();
    page.currentUrl = 'https://evil.test/';
    await controller.send({ type: 'passwordFill', requestId: 'r1', fieldToken: 'tok-1', entryId });
    await settle();
    expect(ofType(await controller.drain(), 'passwordFillResult')).toEqual([
      { type: 'passwordFillResult', requestId: 'r1', ok: false, reason: 'origin-changed' },
    ]);
    expect(fills).toEqual([]);
    await close();
  });

  it('asks for the system password first when fills need it', async () => {
    const { controller, entryId, fills, close } = await withSaved();
    settings = { ...settings, fillRequiresReauth: true };
    await controller.drain();
    await controller.send({ type: 'passwordFill', requestId: 'r1', fieldToken: 'tok-1', entryId });
    expect(ofType(await controller.drain(), 'passwordFillResult')).toEqual([
      { type: 'passwordFillResult', requestId: 'r1', ok: false, reason: 'reauth-required' },
    ]);
    ticketOk = true;
    await controller.send({
      type: 'passwordFill',
      requestId: 'r2',
      fieldToken: 'tok-1',
      entryId,
      fillTicket: 'ticket',
    });
    await settle();
    expect(fills).toHaveLength(1);
    expect(ofType(await controller.drain(), 'passwordFillResult')[0]).toMatchObject({ requestId: 'r2', ok: true });
    await close();
  });

  it('drops fills from a viewer that does not control the tab, and offers no dropdown for a new-password field', async () => {
    const { attach, controller, entryId, fills, report, close } = await withSaved();
    const watcher = await attach(true);
    await watcher.send({ type: 'passwordFill', requestId: 'r1', fieldToken: 'tok-1', entryId });
    expect(fills).toEqual([]);
    expect(ofType(await watcher.drain(), 'passwordFillResult')).toEqual([]);
    await controller.drain();
    report('fieldFocused', { ...focus, fieldToken: 'tok-2', role: 'new-password' });
    await flush();
    expect(ofType(await controller.drain(), 'passwordField')).toEqual([]);
    await close();
  });

  it('clears the dropdown on Escape', async () => {
    const { controller, close } = await withSaved();
    await controller.drain();
    await controller.send({ type: 'passwordFieldDismiss', fieldToken: 'tok-1' });
    expect(ofType(await controller.drain(), 'passwordField')).toEqual([{ type: 'passwordField', field: null }]);
    await close();
  });

  it('never pushes a saved or typed password to any viewer', async () => {
    const ctx = await withSaved();
    const watcher = await ctx.attach(true);
    await ctx.controller.send({ type: 'passwordFill', requestId: 'r1', fieldToken: 'tok-1', entryId: ctx.entryId });
    await ctx.login();
    await ctx.controller.drain();
    await watcher.drain();
    const all = JSON.stringify(ctx.outputs);
    expect(all).not.toContain(PASSWORD);
    expect(all).not.toContain(TYPED);
    await ctx.close();
  });
});
