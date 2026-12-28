/**
 * remarkSettingsPaths (PAN-7826): makes each step of a path such as
 * `Settings → Tracker Keys → Connect Jira` a link to its place on the settings page.
 *
 * Agents write a path plain, bold as a whole, or bold name by name. `**Settings** → **Network**`
 * is three nodes, so the text of a block is read across its formatting and the links are then cut
 * into the text nodes. Code, links and line breaks end a run of text, so nothing in them is linked.
 */
import { findSettingsPaths, settingsPlaceHref } from '@overdeck/contracts';

interface MarkdownNode {
  type: string;
  value?: string;
  url?: string;
  title?: string | null;
  children?: MarkdownNode[];
}

const FORMATTING_NODE_TYPES = new Set(['strong', 'emphasis', 'delete']);
const RUN_END_NODE_TYPES = new Set(['code', 'inlineCode', 'link', 'linkReference', 'definition', 'image', 'imageReference', 'html', 'break']);

/** Cut the steps found in one run of text nodes into those nodes. */
function linkRun(run: readonly MarkdownNode[], replacements: Map<MarkdownNode, MarkdownNode[]>): void {
  const steps = findSettingsPaths(run.map((node) => node.value).join(''), { formerly: true }).flatMap((match) => match.steps);
  if (steps.length === 0) return;
  let nodeStart = 0;
  for (const node of run) {
    const text = node.value!;
    const nodeEnd = nodeStart + text.length;
    const pieces: MarkdownNode[] = [];
    let done = 0;
    const pushText = (end: number) => {
      if (end > done) pieces.push({ type: 'text', value: text.slice(done, end) });
    };
    for (const step of steps) {
      if (step.end <= nodeStart || step.start >= nodeEnd) continue;
      const start = Math.max(0, step.start - nodeStart);
      const end = Math.min(text.length, step.end - nodeStart);
      pushText(start);
      pieces.push({ type: 'link', url: settingsPlaceHref(step.id), title: null, children: [{ type: 'text', value: text.slice(start, end) }] });
      done = end;
    }
    if (pieces.length > 0) {
      pushText(text.length);
      replacements.set(node, pieces);
    }
    nodeStart = nodeEnd;
  }
}

export function remarkSettingsPaths() {
  return (tree: MarkdownNode, file: unknown) => {
    // The whole cost for a message that names no setting.
    if (!String(file).includes('Settings')) return;

    const replacements = new Map<MarkdownNode, MarkdownNode[]>();
    let run: MarkdownNode[] = [];
    const endRun = () => {
      if (run.length > 0) linkRun(run, replacements);
      run = [];
    };
    const read = (node: MarkdownNode) => {
      if (node.type === 'text' && node.value !== undefined) {
        run.push(node);
        return;
      }
      const inRun = FORMATTING_NODE_TYPES.has(node.type);
      if (!inRun) endRun();
      if (RUN_END_NODE_TYPES.has(node.type)) return;
      node.children?.forEach(read);
      if (!inRun) endRun();
    };
    read(tree);
    if (replacements.size === 0) return;

    const replace = (node: MarkdownNode) => {
      if (!node.children) return;
      node.children.forEach(replace);
      node.children = node.children.flatMap((child) => replacements.get(child) ?? [child]);
    };
    replace(tree);
  };
}
