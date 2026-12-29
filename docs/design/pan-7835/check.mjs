// Opens every state of the Talk mockup (PAN-7835) in both variants and both ways to say the answer, at 1440 and 390 px,
// light and dark, in its own headless browser. Fails on a console error, on sideways scrolling and on a button without a name.
//
//   node docs/design/pan-7835/check.mjs            check, and write the pictures (desktop light, phone dark)
//   node docs/design/pan-7835/check.mjs --no-shots check only
import { mkdir } from 'node:fs/promises';
import { launch } from '../browser/tools/launch.mjs';

const page_url = new URL('index.html', import.meta.url).href;
const shots = new URL('screenshots/', import.meta.url).pathname;
const withShots = !process.argv.includes('--no-shots');
const problems = [];

const browser = await launch();
await mkdir(shots, { recursive: true });

async function check(width, screen, theme, by) {
  const page = await browser.newPage({ viewport: { width, height: width > 700 ? 900 : 844 } });
  let at = 'start';
  page.on('console', (message) => { if (message.type() === 'error') problems.push(`${at}: console: ${message.text()}`); });
  page.on('pageerror', (error) => problems.push(`${at}: ${error.message}`));
  page.on('request', (request) => {
    if (!/^(file|data):/.test(request.url())) problems.push(`${at}: loads ${request.url()}`);
  });
  await page.goto(page_url);
  const { states, moments, settings, result } = await page.evaluate(() => ({
    states: Object.keys(STATES), moments: MOMENTS, settings: SETTINGS, result: R.haruSaysAnswers,
  }));
  // After the trial the page shows only the way that applies.
  if (result !== null && by !== (result ? 'haru' : 'overdeck')) { await page.close(); return 0; }
  if (states.length !== 12) problems.push(`expected 12 states, found ${states.length}`);
  let count = 0;
  for (const state of states) {
    for (const variant of settings.includes(state) || state === 'trouble' ? ['panel'] : ['panel', 'bar']) {
      for (let moment = 0; moment < (moments[state]?.length ?? 1); moment++) {
        at = `${state}/${moment}/${screen}/${variant}/${theme}/${by}`;
        await page.evaluate((hash) => { location.hash = hash; }, at);
        await page.waitForFunction((want) => S.state === want.state && S.variant === want.variant
          && S.moment === want.moment && S.theme === want.theme && S.screen === want.screen && by() === want.by,
        { state, variant, moment, theme, screen, by });
        const found = await page.evaluate(() => {
          const wide = [document.documentElement, ...document.querySelectorAll('body *')]
            .filter((el) => el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0
              && !el.closest('.cut') && !el.closest('select') && getComputedStyle(el).display !== 'inline')
            .map((el) => el.id || el.className || el.tagName);
          const unnamed = [...document.querySelectorAll('button, select, input')].filter((el) => {
            const label = el.closest('label')?.textContent ?? '';
            return !(el.getAttribute('aria-label') || el.textContent.trim() || label.trim());
          }).map((el) => el.outerHTML.slice(0, 80));
          const nowhere = [...document.querySelectorAll('[data-go]')].map((el) => el.dataset.go).filter((to) => !STATES[to]);
          return { wide, unnamed, nowhere };
        });
        for (const name of found.wide) problems.push(`${at}: scrolls sideways: ${name}`);
        for (const name of found.unnamed) problems.push(`${at}: button without a name: ${name}`);
        for (const name of found.nowhere) problems.push(`${at}: leads to an unknown state: ${name}`);
        count++;
        if (withShots && ((width === 1440 && screen === 'desktop' && theme === 'light') || (width === 390 && theme === 'dark'))
          && (by === 'overdeck' || ['off', 'installing', 'answer', 'call'].includes(state))) {
          const name = [state, moments[state] ? moment + 1 : '', settings.includes(state) || state === 'trouble' ? '' : variant, screen, by === 'haru' ? 'haru-answers' : ''];
          await page.screenshot({ path: `${shots}${name.filter(Boolean).join('-')}.png` });
        }
      }
    }
  }
  await page.close();
  return count;
}

try {
  const counts = await Promise.all(['haru', 'overdeck'].flatMap((by) => [
    check(1440, 'desktop', 'light', by), check(1440, 'desktop', 'dark', by),
    check(390, 'phone', 'light', by), check(390, 'phone', 'dark', by),
    check(1440, 'phone', 'light', by),
  ]));
  console.log(`${counts.reduce((sum, count) => sum + count)} views checked, ${problems.length} problems`);
} finally {
  await browser.close();
}
for (const problem of new Set(problems)) console.error(problem);
process.exitCode = problems.length ? 1 : 0;
