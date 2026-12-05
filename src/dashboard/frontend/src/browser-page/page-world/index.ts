// PAN-6040 (browser P4): the page-world script (react-grab plus the fiber walk,
// PRD D-4, WI-9). Bundled by scripts/build-browser-page-scripts.mjs into
// src/lib/browser/design/page-world.generated.ts as `PAGE_WORLD_FUNCTION`,
// which the host runs with `Runtime.callFunctionOn` on the element (`this`).
// This is the build stub; the capture arrives with WI-9.
export function elementContext(_element: Element): null {
  return null
}
