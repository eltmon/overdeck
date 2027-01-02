/**
 * What the AI is told to make in the folder of a simple thing (PAN-8319): one page that opens by itself. Only
 * conversations that began in the simple view get it; `beganAsSimpleThing` reads the same mark.
 */
import { isSimpleThingFolder } from '../overdeck/thing-folder.js';

export const SIMPLE_THING_HEADING = '## What to make here';

const SECTION = `${SIMPLE_THING_HEADING}

The person is not a programmer. Make what they ask for as one page: \`index.html\` at the top of this folder, complete
in itself, with its styles and scripts inside. It must open with a double click, without a server, without anything to
install and without the internet. Give it a short \`<title>\`: the name of the thing. It must work with a mouse, a finger
and a keyboard, on a wide screen and on a phone. A game waits on its first picture until the person presses Enter or
clicks, says so there, and can be played without sound. Keep pictures in the folder \`Pictures\`.

If the person asks for a text or asks a question, answer it and make no page.

To change the thing, change the same \`index.html\`.

End with one or two plain sentences: how to use it, or what is different now. Never ask the person to run a command, to
install something or to open a file. Do not write about files, code or tools.`;

/** The section for this folder, or an empty text. */
export function renderSimpleThingSection(workspace: string): string {
  return isSimpleThingFolder(workspace) ? SECTION : '';
}
