/**
 * PAN-7795: a page start shows no half-read number in the top bar's "Needs you" button. The first load
 * shows no digit and then the complete number; a reload shows the last number in grey, in the same width.
 *
 * The page comes from an isolated dashboard (`npm run build` first). Only the combined needs-you read is faked.
 */
import { expect, test, type Page } from '@playwright/test';
import type { NeedsYouListItem } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

test.setTimeout(120_000);

/** Longer than the page's own feeds need, so that a half-read number would show. */
const ANSWER_MS = 1_000;

const QUESTIONS = ['a', 'b', 'c', 'd'].map((id) => ({
  id: `q-0000000${id}`, title: `Question ${id}?`, askerKind: 'conversation', askerId: 'chat', askerLabel: 'Chat', askerEnded: false, issueId: null,
  context: 'The build is ready.', choices: [], recommended: null, careful: false, link: null, allowFreeAnswer: true,
  askedAt: '2026-12-28T10:00:00.000Z', status: 'open', answer: null, lastError: null,
}));
const LIST = QUESTIONS.map((question) => ({
  key: `decision:${question.id}`, kind: 'decision', title: question.title, ask: question.context,
  decision: { id: question.id, source: 'conversation', label: question.title, kinds: ['agentQuestion'], since: question.askedAt, blocking: false, agentQuestion: question },
})) as unknown as NeedsYouListItem[];

interface Frame { text: string; grey: boolean; width: number }

/** Notes the button on every animation frame, one entry per change, once its font is there. */
function noteFrames(): void {
  const frames: Frame[] = [];
  (window as unknown as { __needsYouFrames: Frame[] }).__needsYouFrames = frames;
  const note = () => {
    const button = document.querySelector<HTMLElement>('[data-testid="flywheel-needs-you-indicator"]');
    const count = button?.querySelector<HTMLElement>('[data-testid="needs-you-count"]');
    if (button && count && document.fonts.check(getComputedStyle(button).font)) {
      const frame = {
        text: count.textContent ?? '',
        grey: count.classList.contains('text-muted-foreground'),
        width: Math.round(button.getBoundingClientRect().width * 10) / 10,
      };
      if (JSON.stringify(frame) !== JSON.stringify(frames.at(-1))) frames.push(frame);
    }
    requestAnimationFrame(note);
  };
  requestAnimationFrame(note);
}

let dashboard: IsolatedDashboard;
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });

async function framesUntilComplete(page: Page): Promise<Frame[]> {
  await expect(page.getByTestId('flywheel-needs-you-indicator')).toHaveAccessibleName('4 things need you', { timeout: 30_000 });
  return page.evaluate(async () => {
    // The name can be there before the next frame notes the number.
    for (let i = 0; i < 2; i++) await new Promise((resolve) => { requestAnimationFrame(resolve); });
    return (window as unknown as { __needsYouFrames: Frame[] }).__needsYouFrames;
  });
}

test('the number appears once, complete, and the button keeps its width', async ({ page }) => {
  await page.addInitScript(noteFrames);
  await page.route(/\/api\/needs-you\/feeds(\?|$)/, async (route) => {
    await new Promise((resolve) => { setTimeout(resolve, ANSWER_MS); }); // wall-clock-ok: the late answer is what this run is about; nothing is asserted about its length
    const list = new URL(route.request().url()).searchParams.get('list') === '1' ? { list: LIST } : {};
    // The revision is above any that the server names, so the page does not ask again.
    await route.fulfill({ json: { revision: 1_000_000, unanswered: [], feeds: { questions: { questions: QUESTIONS, endedIds: [] } }, ...list } });
  });

  await page.goto(dashboard.baseUrl, { waitUntil: 'domcontentloaded' });
  const first = await framesUntilComplete(page);
  expect(first.map(({ text }) => text)).toEqual(['', '4']);
  expect(new Set(first.map(({ width }) => width)).size, JSON.stringify(first)).toBe(1);

  await page.reload({ waitUntil: 'domcontentloaded' });
  const again = await framesUntilComplete(page);
  expect(again.map(({ text, grey }) => ({ text, grey }))).toEqual([{ text: '4', grey: true }, { text: '4', grey: false }]);
  expect(new Set(again.map(({ width }) => width)).size, JSON.stringify(again)).toBe(1);
});
