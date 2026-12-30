/**
 * Shared Monaco setup (PAN-5187, D-C16).
 *
 * Every Monaco editor in the dashboard (the Context page and the code
 * pane) uses one global Monaco instance. `ensureMonaco()` points
 * `@monaco-editor/react` at the locally bundled `editor.api.js` and gives
 * Monaco its web workers through Vite `?worker` imports. This local
 * dashboard must not depend on a public CDN to open an editor.
 *
 * Only `editor.api.js` is imported here. The all-language bundle (the
 * `monaco-editor` package entry) is imported by the code pane's lazy chunk,
 * so the Context page never loads it. `monaco-sizes.css` defines the sizes
 * and shadows that Monaco's own styles expect from VS Code (PAN-7816).
 */
import { loader } from '@monaco-editor/react';
import * as monaco from 'monaco-editor/editor/editor.api.js';
import EditorWorker from 'monaco-editor/editor/editor.worker?worker';
import CssWorker from 'monaco-editor/language/css/css.worker?worker';
import HtmlWorker from 'monaco-editor/language/html/html.worker?worker';
import JsonWorker from 'monaco-editor/language/json/json.worker?worker';
import TsWorker from 'monaco-editor/language/typescript/ts.worker?worker';
import './monaco-sizes.css';

export type MonacoWorkerKind = 'json' | 'css' | 'html' | 'typescript' | 'editor';

/** The worker Monaco asks for by language label; labels without a language service use the editor worker. */
export function workerKindForLabel(label: string): MonacoWorkerKind {
  switch (label) {
    case 'json':
      return 'json';
    case 'css':
    case 'scss':
    case 'less':
      return 'css';
    case 'html':
    case 'handlebars':
    case 'razor':
      return 'html';
    case 'typescript':
    case 'javascript':
      return 'typescript';
    default:
      return 'editor';
  }
}

function createWorker(kind: MonacoWorkerKind): Worker {
  switch (kind) {
    case 'json':
      return new JsonWorker();
    case 'css':
      return new CssWorker();
    case 'html':
      return new HtmlWorker();
    case 'typescript':
      return new TsWorker();
    case 'editor':
      return new EditorWorker();
  }
}

/**
 * Monaco 0.58 shows no hover while a mouse button is held. Its hover controller
 * misses the release of the right button, because the menu is open by then, so
 * after a right click no hover opened until the next click (PAN-7816). A pointer
 * that moves with no button held corrects it. `_isMouseDown` is private; the
 * hover test in `pan-5187-code-pane.spec.ts` fails if Monaco renames it.
 */
export function keepHoversAfterMenu(editor: monaco.editor.ICodeEditor): void {
  editor.onMouseMove(({ event }) => {
    if (event.browserEvent.buttons !== 0) return;
    const hover = editor.getContribution('editor.contrib.contentHover') as { _isMouseDown?: boolean } | null;
    if (hover?._isMouseDown) hover._isMouseDown = false;
  });
}

let configured = false;

/** Configure Monaco's workers and loader once; later calls do nothing. */
export function ensureMonaco(): void {
  if (configured) return;
  configured = true;
  self.MonacoEnvironment = { getWorker: (_workerId, label) => createWorker(workerKindForLabel(label)) };
  monaco.editor.onDidCreateEditor(keepHoversAfterMenu);
  loader.config({ monaco });
}
