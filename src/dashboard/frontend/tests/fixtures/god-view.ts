/**
 * PAN-8031: an orb is paint on a canvas, and `window.__orbs` has no place for it, because the river moves it.
 * The canvas writes the ID of the issue above the orb in each frame, so the place is read from that write (PAN-8096).
 * Only for an orb in the river: a parked or waiting orb has its label elsewhere.
 */
import { expect, type Page } from '@playwright/test';

/** From the baseline of the label down to the middle of the orb: the label is 8 px above a radius of 11 to 14 px. */
const LABEL_TO_ORB = 20;

/**
 * Stops the aurora, the WebGL background of God View. Playwright lets Chromium draw it on the processor where there is
 * no graphics card (CI), and it alone takes the page from 30 frames a second to under 3. Then the tooltip comes too late
 * for the pointer, and the drawer too late for a click on an orb or on a row of the news feed (PAN-8264). No test reads
 * it. Fails when God View has no such canvas.
 */
export async function stopAurora(page: Page): Promise<void> {
  const canvas = page.locator('canvas.confluence-gl');
  await expect(canvas).toBeAttached({ timeout: 25_000 });
  const stopped = await canvas.evaluate((element: HTMLCanvasElement) => {
    const gl = element.getContext('webgl');
    // Lost already, the context gives no extension.
    if (!gl || gl.isContextLost()) return true;
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return gl.isContextLost();
  });
  expect(stopped, 'the aurora is stopped').toBe(true);
}

/** The place of the orb in the next frame. `press` clicks the canvas there in the same task, so the orb cannot move first; that also works below the drawer's backdrop. */
async function placeOrb(page: Page, issueId: string, press: boolean): Promise<{ x: number; y: number }> {
  await stopAurora(page);
  const point = await page.getByLabel('Confluence pipeline river').evaluate(async (element, { id, drop, click }) => {
    const store = window as unknown as { __orbLabels?: Map<string, { x: number; y: number }> };
    if (!store.__orbLabels) {
      const labels = (store.__orbLabels = new Map<string, { x: number; y: number }>());
      const write = CanvasRenderingContext2D.prototype.fillText;
      CanvasRenderingContext2D.prototype.fillText = function (...args) {
        if (this.canvas.getAttribute('aria-label') === 'Confluence pipeline river') labels.set(args[0], { x: args[1], y: args[2] });
        write.apply(this, args);
      };
    }
    const texts = [id, `${id} ⚠`];
    for (const text of texts) store.__orbLabels.delete(text);
    for (let frame = 0; frame < 5; frame++) {
      await new Promise((done) => requestAnimationFrame(done));
      const label = texts.map((text) => store.__orbLabels!.get(text)).find(Boolean);
      if (!label) continue;
      const { left, top } = element.getBoundingClientRect();
      const at = { clientX: left + label.x, clientY: top + label.y + drop, bubbles: true };
      if (click) {
        element.dispatchEvent(new MouseEvent('mousemove', at));
        element.dispatchEvent(new MouseEvent('click', at));
      }
      return { x: at.clientX, y: at.clientY };
    }
    return null;
  }, { id: issueId, drop: LABEL_TO_ORB, click: press });
  expect(point, `the label of the orb of ${issueId}`).not.toBeNull();
  return point!;
}

/** Leaves the pointer on the orb of the issue, with its tooltip shown. */
export async function findOrb(page: Page, issueId: string): Promise<{ x: number; y: number }> {
  let found = { x: 0, y: 0 };
  // A new orb slides in, so the first place can be behind it.
  await expect(async () => {
    found = await placeOrb(page, issueId, false);
    await page.mouse.move(found.x, found.y);
    await expect(page.getByTestId('orb-tooltip').locator('strong')).toHaveText(issueId, { timeout: 2_000 });
  }).toPass({ timeout: 40_000 });
  return found;
}

/** A click of the pointer on the orb, until the drawer has its issue. A second click would hit the drawer's backdrop and close it, so the drawer gets its time. */
export async function pressOrb(page: Page, issueId: string): Promise<{ x: number; y: number }> {
  let found = { x: 0, y: 0 };
  await expect(async () => {
    found = await findOrb(page, issueId);
    await page.mouse.click(found.x, found.y);
    await expect(page.getByTestId('issue-drawer')).toHaveAccessibleName(`Issue ${issueId}`, { timeout: 10_000 });
  }).toPass({ timeout: 60_000 });
  return found;
}

/** A click on an orb while the drawer is open. Its backdrop takes the pointer, so the click goes to the canvas itself. */
export async function pressOrbBehindDrawer(page: Page, issueId: string): Promise<{ x: number; y: number }> {
  let found = { x: 0, y: 0 };
  await expect(async () => { found = await placeOrb(page, issueId, true); }).toPass({ timeout: 40_000 });
  return found;
}
