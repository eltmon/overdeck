// Builds ../index.html: one file, no network. Run: node docs/design/mockups/backlog-page/source/build.mjs
import { readFileSync, writeFileSync } from 'node:fs';
const here = (path) => new URL(path, import.meta.url);
const read = (path) => readFileSync(here(path), 'utf8');
const face = (family, file) =>
  `@font-face{font-family:'${family}';font-weight:100 900;src:url(data:font/woff2;base64,${readFileSync(here(`../../../../../src/dashboard/frontend/public/fonts/${file}`)).toString('base64')}) format('woff2')}`;
const parts = {
  FONTS: face('Geist Variable', 'Geist-Variable.woff2') + '\n' + face('Geist Mono Variable', 'GeistMono-Variable.woff2'),
  STYLE: ['tokens.css', 'style.css'].map(read).join(''),
  SCRIPT: ['icons.js', 'data.js', 'model.js', 'map.js', 'app.js'].map(read).join(''),
};
let page = read('page.html');
for (const [name, text] of Object.entries(parts)) page = page.replace(`/*${name}*/`, () => text);
writeFileSync(here('../index.html'), page);
