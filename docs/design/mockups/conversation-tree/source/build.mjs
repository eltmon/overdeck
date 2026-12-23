// Builds ../index.html: one file, no network. Run: node docs/design/mockups/conversation-tree/source/build.mjs
import { readFileSync, writeFileSync } from 'node:fs';
const here = (path) => new URL(path, import.meta.url);
const read = (path) => readFileSync(here(path), 'utf8');
const fonts = '../../../../../src/dashboard/frontend/public/fonts/';
const face = (family, file) =>
  `@font-face{font-family:'${family}';font-weight:100 900;src:url(data:font/woff2;base64,${readFileSync(here(fonts + file)).toString('base64')}) format('woff2')}`;
const parts = {
  FONTS: face('Geist Variable', 'Geist-Variable.woff2') + '\n' + face('DM Sans', 'DMSans-Variable.woff2'),
  STYLE: read('tokens.css') + read('style.css'),
  ICONS: read('icons.svg'),
  SCRIPT: read('data.js') + read('app.js'),
};
let page = read('page.html');
for (const [name, text] of Object.entries(parts)) page = page.replace(`/*${name}*/`, () => text);
writeFileSync(here('../index.html'), page);
