/**
 * What the stand-in programs make (PAN-8319): a small game, a web page, or only an answer. A page sets `location.hash`
 * after its title, because the server reads the title of a tab only after a load or a change of the address.
 */
import type { Locator, Page } from '@playwright/test';

export const GAME_ANSWER = 'Press Enter, then catch the stars with the arrow keys.';
export const PAGE_ANSWER = 'Your garden is on one page, with room for more pictures.';
export const TEXT_ANSWER = 'Call it Star Catcher. Two more ideas: Night Flight and Comet Rush.';

/** The title is "Space game", and each change gives it the next number and another sky. */
const GAME = `<!doctype html>
<html lang="en"><meta charset="utf-8"><title>TITLE</title>
<style>html,body{margin:0;height:100%;overflow:hidden;background:SKY}canvas{display:block;width:100vw;height:100vh}</style>
<canvas></canvas>
<script>
const canvas = document.querySelector('canvas'), g = canvas.getContext('2d');
let playing = false;
const draw = () => {
  const w = canvas.width = innerWidth, h = canvas.height = innerHeight;
  g.fillStyle = '#fff';
  for (let i = 0; i < 70; i++) g.fillRect((i * 137.5) % w, (i * i * 31) % h, 2, 2);
  g.fillStyle = '#8b93a7';
  for (const [x, y, r] of [[.2, .3, 26], [.55, .18, 18], [.8, .42, 32]]) { g.beginPath(); g.arc(x * w, y * h, r, 0, 7); g.fill(); }
  g.fillStyle = '#7dd3fc';
  g.beginPath(); g.moveTo(w / 2, h - 90); g.lineTo(w / 2 - 22, h - 40); g.lineTo(w / 2 + 22, h - 40); g.fill();
  g.fillStyle = '#fff'; g.font = '24px sans-serif'; g.textAlign = 'center';
  g.fillText(playing ? 'Stars: 3' : 'Press Enter to start', w / 2, playing ? 40 : h / 2);
};
addEventListener('resize', draw);
addEventListener('keydown', ({ key }) => {
  if (key !== 'Enter') return;
  playing = true;
  draw();
  document.title = 'Playing';
  location.hash = 'playing';
});
draw();
</script></html>`;

const WEB_PAGE = `<!doctype html>
<html lang="en"><meta charset="utf-8"><title>TITLE</title>
<style>body{margin:0;font:18px/1.6 sans-serif;color:#1f2a1c;background:#f4f7ef}main{max-width:620px;margin:auto;padding:48px 24px}h1{color:#2f6b2f}</style>
<main><h1>My garden</h1><p>Tomatoes, beans and a lot of sunflowers.</p><p>In June the roses begin, and the bees come.</p></main></html>`;

/**
 * Inside a stand-in: `makeThing(text, folder)` does what the message asks for and returns the answer. Only in the
 * folder of a thing; everywhere else the answer is "On it.". A page that the test gave goes before its own.
 */
export const makeThingSource = (givenPage: string): string => `
const makeThing = (text, folder) => {
  if (path.basename(path.dirname(folder)) !== 'Overdeck') return 'On it.';
  const file = path.join(folder, 'index.html');
  const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  const isPage = before === null ? /\\b(web ?page|web ?site|page)\\b/i.test(text) : before.includes('My garden');
  if (before === null && !isPage && !/\\bgame\\b/i.test(text)) return ${JSON.stringify(TEXT_ANSWER)};
  const last = /<title>\\D*(\\d*)<\\/title>/.exec(before ?? '');
  const number = last ? ' ' + (Number(last[1] || 1) + 1) : '';
  const page = fs.existsSync(${JSON.stringify(givenPage)}) ? fs.readFileSync(${JSON.stringify(givenPage)}, 'utf8') : isPage ? ${JSON.stringify(WEB_PAGE)} : ${JSON.stringify(GAME)};
  fs.writeFileSync(file, page.replace('TITLE', (isPage ? 'My garden' : 'Space game') + number).replace('SKY', number ? '#2a1140' : '#0b1026'));
  return number ? 'It is changed. ' + (isPage ? 'Look at it again.' : 'Press Enter again.') : isPage ? ${JSON.stringify(PAGE_ANSWER)} : ${JSON.stringify(GAME_ANSWER)};
};`;

/** The answer of a stand-in to a first message, in the simple view or in the full conversation. */
export const firstAnswer = (page: Page): Locator =>
  page.locator('[data-component="simple-conversation"], [data-conversation-panel]').first().getByText(/^(On it\.|Press Enter, then|Your garden is)/).last();
