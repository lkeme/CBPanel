import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { isValidElement, type ReactElement, type ReactNode } from "react";

// Only Vite resolves image imports.
registerHooks({
  load: (url, context, nextLoad) => (/\.(?:png|svg)$/.test(url)
    ? { format: "module", shortCircuit: true, source: "export default '';" }
    : nextLoad(url, context)),
});
const { DesktopTitlebar } = await import("./DesktopTitlebar");

function elements(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elements(node.props.children as ReactNode)];
}

// Tauri's drag script maximizes on the second mousedown of a drag region. The browser fires `dblclick` for
// the same gesture, so a handler on such an element toggles the window straight back.
test("no drag region handles a double click itself", () => {
  const regions = elements(DesktopTitlebar({ closeWindow: () => {}, t: (key) => key, versions: { app: "1.0.0", wrapper: "0.8.0" } }))
    .filter((element) => "data-tauri-drag-region" in element.props);
  assert.ok(regions.length >= 2);
  for (const region of regions) assert.equal(region.props.onDoubleClick, undefined, String(region.type));
});
