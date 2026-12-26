/**
 * PAN-7438: two processes in one, each with its own copy of every module, as the dashboard server and its Deacon have.
 *
 * `vi.resetModules()` is not enough for that. It empties the one registry, so an `import()` that the server makes
 * later gets the Deacon's modules, with the Deacon's caches and budget door. Here the state that Vitest keeps for a
 * module depends on the simulated process that asks. Modules mocked with a factory stay shared, as they do over a reset.
 *
 * It uses Vitest internals. `assertSeparateModules` fails with a clear text when an update changes them.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

/** What Vite's module runner keeps for a module it evaluated. */
interface ModuleState { promise: unknown; exports: unknown; evaluated: boolean; importers: Set<string> }
interface VitestWorker { evaluatedModules: Registry; resolvingModules: ReadonlySet<string> }
interface Registry { idToModuleMap: Map<string, ModuleState>; ensureModule: (id: string, url: string) => ModuleState }

const STATE = ['promise', 'exports', 'evaluated', 'importers'] as const;
/** The same modules that `vi.resetModules()` leaves alone. */
const SHARED = /^mock:|\/vitest\/dist\/|vitest-virtual-\w+\/dist|@vitest\/dist/;

export class SimulatedProcess<Name extends string> {
  readonly modules = new WeakMap<object, ModuleState>();
  constructor(readonly name: Name) {}
}

const running = new AsyncLocalStorage<SimulatedProcess<string>>();

/** Runs `run`, and all that follows from it, as `process`. */
export function runAs<T>(process: SimulatedProcess<string>, run: () => T): T {
  return running.run(process, run);
}

export function currentProcess(): SimulatedProcess<string> | undefined {
  return running.getStore();
}

const vitestWorker = (): VitestWorker => (globalThis as unknown as { __vitest_worker__: VitestWorker }).__vitest_worker__;

/** Modules that an `import()` waits for now. On a busy computer one takes longer than any fixed pause. */
export function modulesOnTheirWay(): number {
  return vitestWorker().resolvingModules.size;
}

/** Returns the undo. */
export function separateModules(): () => void {
  const registry = vitestWorker().evaluatedModules;
  const split = new Map<ModuleState, ModuleState>();
  const separate = (id: string, node: ModuleState): void => {
    if (split.has(node) || SHARED.test(id)) return;
    const { promise, exports, evaluated, importers } = node;
    const main: ModuleState = { promise, exports, evaluated, importers };
    split.set(node, main);
    const stateOf = (): ModuleState => {
      const process = running.getStore();
      if (!process) return main;
      let state = process.modules.get(node);
      if (!state) process.modules.set(node, state = { promise: undefined, exports: undefined, evaluated: false, importers: new Set() });
      return state;
    };
    for (const name of STATE) {
      Object.defineProperty(node, name, { configurable: true, enumerable: true, get: () => stateOf()[name], set: (value: never) => { stateOf()[name] = value; } });
    }
  };
  for (const [id, node] of registry.idToModuleMap) separate(id, node);
  const ensure = registry.ensureModule;
  registry.ensureModule = function (this: Registry, id, url) {
    const node = Reflect.apply(ensure, this, [id, url]) as ModuleState;
    separate(id, node);
    return node;
  };
  return () => {
    registry.ensureModule = ensure;
    for (const [node, main] of split) {
      for (const name of STATE) Object.defineProperty(node, name, { configurable: true, enumerable: true, writable: true, value: main[name] });
    }
  };
}

/** The two must have different instances of a module they both load, also when the first one imports it late. */
export async function assertSeparateModules(one: SimulatedProcess<string>, two: SimulatedProcess<string>): Promise<void> {
  const load = () => import('../../src/lib/github-quota/budget.js');
  const [first, second, again] = [await runAs(one, load), await runAs(two, load), await runAs(one, load)];
  if (first === second || first !== again) throw new Error('Vitest keeps its modules in another way now: adapt tests/integration/github-start-modules.ts');
}
