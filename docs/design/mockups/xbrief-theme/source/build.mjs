// Builds ../index.html: one file, no network. Run: node docs/design/mockups/xbrief-theme/source/build.mjs
// The conversation tree is direction B from ../../conversation-tree/source, not a copy.
import { readFileSync, writeFileSync } from 'node:fs';
const here = (path) => new URL(path, import.meta.url);
const read = (path) => readFileSync(here(path), 'utf8');
const tree = (path) => read(`../../conversation-tree/source/${path}`);
const face = (family, file) =>
  `@font-face{font-family:'${family}';font-weight:100 900;src:url(data:font/woff2;base64,${readFileSync(here(`../../../../../src/dashboard/frontend/public/fonts/${file}`)).toString('base64')}) format('woff2')}`;
const parts = {
  FONTS: face('Geist Variable', 'Geist-Variable.woff2') + '\n' + face('Geist Mono Variable', 'GeistMono-Variable.woff2'),
  STYLE: tree('tokens.css') + read('tokens.css') + tree('rows.css') + read('style.css'),
  ICONS: read('icons.svg'),
  SCRIPT: tree('data.js') + tree('rows.js') + tree('behavior.js') + read('app.js'),
};
let page = read('page.html');
for (const [name, text] of Object.entries(parts)) page = page.replace(`/*${name}*/`, () => text);
writeFileSync(here('../index.html'), page);
