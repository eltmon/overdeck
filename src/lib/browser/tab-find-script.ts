/**
 * The find-in-page script (PAN-6039 WI-11, D-8), run in the `overdeck-chrome` isolated world.
 * It defines `__overdeckFind` once per document: `search(text)` walks the text nodes of the
 * document and its open shadow roots (iframes excluded; script, style and template content
 * skipped), matches case-insensitively within each text node, keeps at most 1000 matches and
 * paints them with the CSS Custom Highlight API (`overdeck-find`, and `overdeck-find-active`
 * for the active one) styled by one adopted stylesheet, so the page's DOM never changes.
 * `move(forward)` moves the active match (wrapping) and scrolls it into view; `stop()` removes
 * the highlights and the stylesheet. Each returns `{ text, activeIndex, total, capped }`.
 * Plain ES2020, no imports.
 */
import { BROWSER_FIND_MAX_MATCHES } from '@overdeck/contracts';

export const FIND_LIBRARY = `(() => {
  if (globalThis.__overdeckFind) return;
  const MAX = ${BROWSER_FIND_MAX_MATCHES};
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(
    "::highlight(overdeck-find){background-color:#f5d76e;color:inherit}" +
    "::highlight(overdeck-find-active){background-color:#f0a030;color:inherit}"
  );
  let state = { text: "", ranges: [], active: -1, capped: false, roots: [] };
  const adopt = (root) => {
    if (!root.adoptedStyleSheets.includes(sheet)) root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
    state.roots.push(root);
  };
  const result = () => ({ text: state.text, activeIndex: state.active, total: state.ranges.length, capped: state.capped });
  const paint = () => {
    CSS.highlights.set("overdeck-find", new Highlight(...state.ranges));
    const active = state.ranges[state.active];
    if (active) CSS.highlights.set("overdeck-find-active", new Highlight(active));
    else CSS.highlights.delete("overdeck-find-active");
  };
  const clear = () => {
    CSS.highlights.delete("overdeck-find");
    CSS.highlights.delete("overdeck-find-active");
    for (const root of state.roots) root.adoptedStyleSheets = root.adoptedStyleSheets.filter((entry) => entry !== sheet);
    state = { text: "", ranges: [], active: -1, capped: false, roots: [] };
  };
  const collect = (root, needle) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: (node) =>
        node.nodeType === Node.ELEMENT_NODE && SKIP.has(node.nodeName) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    });
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        if (node.shadowRoot) {
          adopt(node.shadowRoot);
          collect(node.shadowRoot, needle);
        }
        continue;
      }
      const haystack = node.data.toLowerCase();
      for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + needle.length)) {
        if (state.ranges.length >= MAX) {
          state.capped = true;
          return;
        }
        const range = new Range();
        range.setStart(node, at);
        range.setEnd(node, at + needle.length);
        state.ranges.push(range);
      }
      if (state.capped) return;
    }
  };
  const reveal = () => {
    const range = state.ranges[state.active];
    const element = range && (range.startContainer.parentElement ?? null);
    if (element) element.scrollIntoView({ block: "center", inline: "nearest" });
  };
  globalThis.__overdeckFind = {
    search: (text) => {
      clear();
      state.text = text;
      adopt(document);
      collect(document.body ?? document.documentElement, text.toLowerCase());
      state.active = state.ranges.length > 0 ? 0 : -1;
      paint();
      reveal();
      return result();
    },
    move: (forward) => {
      const total = state.ranges.length;
      if (total === 0) return result();
      state.active = ((state.active + (forward ? 1 : -1)) % total + total) % total;
      paint();
      reveal();
      return result();
    },
    stop: () => {
      clear();
      return result();
    },
    text: () => state.text,
  };
})()`;

/** An expression that runs one find call after defining the library. */
export const findCall = (call: string) => `${FIND_LIBRARY}; globalThis.__overdeckFind.${call}`;
