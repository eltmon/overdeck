// Launches an isolated headless Chromium for the PAN-6036 browser mockup tools.
// Every call starts a new browser with no persistent profile; it never
// attaches to another agent's browser (NFR-5). Playwright's bundled Chromium is
// tried first; when it is not installed ("Executable doesn't exist"), the
// system Chrome is used instead.
import { chromium } from 'playwright';

export async function launch() {
  try {
    return await chromium.launch();
  } catch (err) {
    if (!String(err && err.message).includes("Executable doesn't exist")) throw err;
    console.log('launch: using system Chrome');
    return chromium.launch({ channel: 'chrome' });
  }
}
