// Presses through every state of the mockup (PAN-8205) at 1280 and 390 px, light and dark, with the mouse and the keyboard.
// Fails on a console error, on sideways scrolling and on a control without a name.
//   node docs/design/pan-8205/check.mjs
import { launch } from '../browser/tools/launch.mjs';

const problems = [];
const browser = await launch();
for (const [width, theme] of [[1280, 'light'], [390, 'dark']]) {
  const page = await browser.newPage({ viewport: { width, height: 800 } });
  page.on('console', (message) => { if (message.type() === 'error') problems.push(message.text()); });
  page.on('pageerror', (error) => problems.push(error.message));
  await page.goto(new URL('index.html', import.meta.url).href);
  await page.evaluate((name) => { document.documentElement.dataset.theme = name; }, theme);
  for (const state of await page.evaluate(() => Object.keys(STATES))) {
    await page.getByRole('button', { name: state, exact: true }).press('Enter');
    if (await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)) problems.push(`${state} scrolls sideways at ${width}`);
    if (await page.locator('button, a').evaluateAll((all) => all.some((one) => !one.textContent.trim()))) problems.push(`${state} has a control without a name`);
    await page.screenshot({ path: new URL(`screenshots/${state.replaceAll(' ', '-')}-${width}-${theme}.png`, import.meta.url).pathname });
  }
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByRole('link', { name: 'sources.csv' }).waitFor();
  await page.getByRole('button', { name: /^Spawned by/ }).click();
  if (await page.locator('#parent').getAttribute('aria-selected') !== 'true') problems.push('the starter was not selected');
}
await browser.close();
console.log(problems.join('\n') || 'ok');
process.exitCode = problems.length ? 1 : 0;
