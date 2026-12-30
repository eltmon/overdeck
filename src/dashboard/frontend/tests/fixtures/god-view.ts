/**
 * PAN-8031: an orb is paint on a canvas, and `window.__orbs` has its stage but not its place, because the river moves it.
 * So the pointer looks for it, as a person's does: it moves over the orb's column until the tooltip names the issue.
 */
import { expect, type Page } from '@playwright/test';

/** Where each orb was seen last. An orb drifts slowly, so the next search starts there. */
const lastSeen = new WeakMap<Page, Map<string, { x: number; y: number }>>();

const STAGES = ['PLAN', 'WORK', 'REVIEW', 'TEST', 'MERGE'];

/** Looks for the orb with events on the canvas itself, so it also works below the drawer's backdrop. `press` clicks where it finds the orb. */
async function searchOrb(page: Page, issueId: string, press: boolean): Promise<{ x: number; y: number }> {
  const canvas = page.getByLabel('Confluence pipeline river');
  const stageOf = () => page.evaluate((id) => (window as unknown as { __orbs?: Array<{ id: string; stage: string }> }).__orbs?.find((orb) => orb.id === id)?.stage ?? null, issueId);
  await expect.poll(stageOf, { message: `the orb of ${issueId}`, timeout: 30_000 }).not.toBeNull();
  const column = STAGES.indexOf((await stageOf())!);
  const seen = lastSeen.get(page) ?? new Map<string, { x: number; y: number }>();
  lastSeen.set(page, seen);
  const point = await canvas.evaluate(async (element, { id, from, to, click, near }) => {
    const { left, top, width, height } = element.getBoundingClientRect();
    const frame = () => new Promise((done) => requestAnimationFrame(done));
    const spots: Array<{ x: number; y: number }> = [];
    for (let y = 40; y < height; y += 40) for (let x = Math.max(4, from * width); x < Math.min(width - 4, to * width); x += 40) spots.push({ x, y });
    // From its last place, or from the middle of the river, where most orbs are.
    const start = near ? { x: near.x - left, y: near.y - top } : { x: ((from + to) / 2) * width, y: height * 0.4 };
    const far = (spot: { x: number; y: number }) => Math.hypot(spot.x - start.x, spot.y - start.y);
    for (const { x, y } of [...(near ? [start] : []), ...spots.sort((a, b) => far(a) - far(b))]) {
      element.dispatchEvent(new MouseEvent('mousemove', { clientX: left + x, clientY: top + y, bubbles: true }));
      await frame(); await frame();
      if (document.querySelector('[data-testid="orb-tooltip"] strong')?.textContent === id) {
        if (click) element.dispatchEvent(new MouseEvent('click', { clientX: left + x, clientY: top + y, bubbles: true }));
        return { x: left + x, y: top + y };
      }
    }
    return null;
  }, { id: issueId, from: (column - 0.2) / STAGES.length, to: (column + 1.2) / STAGES.length, click: press, near: seen.get(issueId) });
  expect(point, `the orb of ${issueId} under the pointer`).not.toBeNull();
  seen.set(issueId, point!);
  return point!;
}

/** Leaves the pointer on the orb of the issue, with its tooltip shown. */
export async function findOrb(page: Page, issueId: string): Promise<{ x: number; y: number }> {
  let found = { x: 0, y: 0 };
  // An orb drifts, and a new one slides in, so one pass can miss it.
  await expect(async () => {
    found = await searchOrb(page, issueId, false);
    await page.mouse.move(found.x, found.y);
    await expect(page.getByTestId('orb-tooltip').locator('strong')).toHaveText(issueId, { timeout: 500 });
  }).toPass({ timeout: 40_000 });
  return found;
}

/** A click of the pointer on the orb, until the drawer has its issue: the orb can drift away before the click. */
export async function pressOrb(page: Page, issueId: string): Promise<{ x: number; y: number }> {
  let found = { x: 0, y: 0 };
  await expect(async () => {
    found = await findOrb(page, issueId);
    await page.mouse.click(found.x, found.y);
    await expect(page.getByTestId('issue-drawer')).toHaveAccessibleName(`Issue ${issueId}`, { timeout: 3_000 });
  }).toPass({ timeout: 60_000 });
  return found;
}

/** A click on an orb while the drawer is open. Its backdrop takes the pointer, so the click goes to the canvas itself. */
export async function pressOrbBehindDrawer(page: Page, issueId: string): Promise<{ x: number; y: number }> {
  let found = { x: 0, y: 0 };
  await expect(async () => { found = await searchOrb(page, issueId, true); }).toPass({ timeout: 40_000 });
  return found;
}
