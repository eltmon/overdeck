/**
 * PAN-7143: a remark plugin that renders each single newline in prose as a line
 * break, the way the person typed it. Markdown otherwise joins the lines of a
 * paragraph with a space, so a three-line prompt showed as one line. Used only for
 * user message bubbles; code and inline code keep their text unchanged.
 */

interface SoftBreakNode {
  type: string;
  value?: string;
  children?: SoftBreakNode[];
}

const SKIP_NODE_TYPES = new Set(['code', 'inlineCode', 'html']);

export function remarkSoftBreaks() {
  return (tree: SoftBreakNode) => {
    const visit = (node: SoftBreakNode) => {
      if (!node.children || SKIP_NODE_TYPES.has(node.type)) return;
      const children: SoftBreakNode[] = [];
      for (const child of node.children) {
        if (child.type === 'text' && child.value?.includes('\n')) {
          child.value.split('\n').forEach((part, i) => {
            if (i > 0) children.push({ type: 'break' });
            if (part) children.push({ type: 'text', value: part });
          });
        } else {
          visit(child);
          children.push(child);
        }
      }
      node.children = children;
    };
    visit(tree);
  };
}
