/**
 * A self-contained HTML page for one timelapse: the player bundle and the
 * data are inlined, so the page works from file:// and makes no network
 * request (system fonts come from the theme's fallbacks).
 *
 * Escaping (H5): every "</script" in the player becomes "<\/script", and the
 * JSON block escapes "<", U+2028 and U+2029, so no label or path can close a
 * script element early.
 */

import type { PackedTimelapseData } from '../core/packed.js';
import type { TimelapseData } from '../core/schema.js';

export interface StandalonePageOptions {
  data: TimelapseData | PackedTimelapseData;
  /** The IIFE bundle (dist/timelapse.global.js). */
  playerJs: string;
  title?: string;
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** JSON that is safe inside a <script type="application/json"> element. */
export function jsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

export function scriptForHtml(source: string): string {
  return source.replace(/<\/(script)/gi, (_match, word: string) => `<\\/${word}`);
}

export function renderStandalonePage({ data, playerJs, title = 'Codebase timelapse' }: StandalonePageOptions): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
html,body{margin:0;height:100%;background:#0a0a0f;color:#e8e8f0;font-family:system-ui,sans-serif}
#app{position:fixed;inset:0}
</style>
</head>
<body>
<div id="app"></div>
<script type="application/json" id="timelapse-data">${jsonForScript(data)}</script>
<script>${scriptForHtml(playerJs)}</script>
<script>
(function () {
  var data = JSON.parse(document.getElementById('timelapse-data').textContent);
  var debug = location.hash === '#debug';
  OverdeckTimelapse.mount(document.getElementById('app'), data, { debug: debug, wheelZoom: 'always' });
})();
</script>
</body>
</html>
`;
}
