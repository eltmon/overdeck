// PAN-6300 UAT screenshot: an off skill row stays in place and is muted, and
// the outcome line names the skill. Fixture route (narrative WI-6, option 3):
// the workspace's own dev dashboard, with the conversation's skills endpoints
// mocked, because this fresh workspace stack has no real conversation to
// drive the panel from. The panel is opened via the Zustand store module
// (dynamic import of the dev-served source), not a UI click, since no
// conversation row exists to right-click. See README.md for details and the
// routes that were tried and rejected first.
import { chromium } from '/home/eltmon/Projects/overdeck/workspaces/feature-pan-6300/node_modules/playwright-core/index.mjs';

const dir = '/home/eltmon/.overdeck/tmp/claude-1000/s/434021190048/scratchpad/uat-pan6300';
const DASH = 'https://feature-pan-6300.overdeck.localhost';
const CONV = 'uat-pan6300';
const LABEL = 'uat-pan6300';

function nativeSkill(id, overrides = {}) {
  return {
    id,
    name: id,
    description: `${id} description.`,
    kind: 'native',
    packId: null,
    packName: null,
    origin: 'overdeck',
    core: false,
    optIn: false,
    on: true,
    source: 'default',
    live: 'loaded',
    hiddenBy: null,
    userInvoked: false,
    invocation: `/${id}`,
    inheritedOn: null,
    notCached: false,
    ...overrides,
  };
}

// 6 native skills, id order, 'code-review' is the one that gets turned off.
const skillsOn = [
  nativeSkill('acestep'),
  nativeSkill('code-review'),
  nativeSkill('elevenlabs'),
  nativeSkill('grilling'),
  nativeSkill('hyperframes'),
  nativeSkill('pan', { core: true, source: 'core', invocation: null }),
];
// The POST answer is 'needs-restart' and no restart happens before the
// refetch, so the real server would still read this skill as loaded until
// that restart, not plain 'off'.
const skillsAfterOff = skillsOn.map((s) =>
  s.id === 'code-review' ? { ...s, on: false, live: 'unloads-on-restart' } : s,
);

function effectiveSet(skills) {
  return {
    harness: 'claude-code',
    running: true,
    appliesSkills: true,
    liveKnown: true,
    changeTarget: { kind: 'conversation', name: CONV },
    count: skills.filter((s) => s.on).length,
    skills,
    packs: [],
  };
}

function skillsResponse(skills) {
  return { harness: 'claude-code', running: true, effective: effectiveSet(skills) };
}

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const ctx = await chromium.launchPersistentContext(`${dir}/profile-${Date.now()}`, {
  headless: true,
  ignoreHTTPSErrors: true,
  viewport: { width: 1600, height: 1000 },
});
const page = ctx.pages()[0] ?? (await ctx.newPage());

let turnedOff = false;
await page.route(`**/api/conversations/${CONV}/skills`, async (route) => {
  if (route.request().method() === 'POST') {
    turnedOff = true;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ outcome: 'needs-restart', added: [], warnings: [] }),
    });
    return;
  }
  await route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(skillsResponse(turnedOff ? skillsAfterOff : skillsOn)),
  });
});

await page.goto(`${DASH}/`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(4000);
log('page loaded', page.url());

// No real conversation row exists in this fresh workspace stack to
// right-click for "Skills…", so open the panel through the store module
// directly (Vite dev serves the real source at this path; SkillsPanelHost is
// mounted once at the app root in main.tsx regardless of route).
await page.evaluate(async ({ name, label }) => {
  const mod = await import('/src/components/skills/sessionSkills.ts');
  mod.useSkillsPanelStore.getState().open({ kind: 'conversation', name, label });
}, { name: CONV, label: LABEL });

const dialog = page.getByRole('dialog');
await dialog.waitFor({ timeout: 15000 });
await page.waitForTimeout(500);
log('panel open');

const codeReviewRow = page.getByTestId('skills-panel-row').filter({ hasText: 'code-review' });
await codeReviewRow.getByRole('switch', { name: 'code-review' }).click();
await page.waitForTimeout(1500);
log('clicked code-review switch, turnedOff =', turnedOff);

await dialog.waitFor({ timeout: 10000 });
await page.waitForTimeout(500);

const rowTexts = await page.getByTestId('skills-panel-row').allTextContents();
log('rows:', JSON.stringify(rowTexts));

await page.screenshot({ path: `${dir}/01-skill-off-row.png` });
log('screenshot written');

await ctx.close();
