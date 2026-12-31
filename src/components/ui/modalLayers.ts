import { useEffect, useRef } from "react";

/**
 * Who gets Escape when overlays are stacked.
 *
 * Drawers and dialogs all have to hear the key on `window`, because focus is on <body> right after one
 * opens. With a listener each, one press closed every open layer, or only the one underneath. They
 * register here instead and a single listener hands the key to the topmost layer.
 */
type ModalLayer = { level: number; onEscape: () => void };

/** Mirrors the z-index order in styles.css: a dialog covers a drawer even when the drawer opened later. */
const LAYER_LEVELS = { drawer: 0, dialog: 1 } as const;

export type ModalLayerKind = keyof typeof LAYER_LEVELS;

const layers: ModalLayer[] = [];

/** The part of a keyboard event the dispatcher reads, so it can be exercised without a DOM. */
type EscapeEvent = Pick<KeyboardEvent, "defaultPrevented" | "isComposing" | "key" | "preventDefault">;

export function dispatchModalEscape(event: EscapeEvent): void {
  // `defaultPrevented` means a popover above the layers (Radix menus, tooltips) already used the key.
  if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
  const top = layers.reduce<ModalLayer | undefined>(
    (current, layer) => (current && current.level > layer.level ? current : layer),
    undefined,
  );
  if (!top) return;
  event.preventDefault();
  top.onEscape();
}

export function pushModalLayer(kind: ModalLayerKind, onEscape: () => void): () => void {
  const layer = { level: LAYER_LEVELS[kind], onEscape };
  if (layers.length === 0) window.addEventListener("keydown", dispatchModalEscape);
  layers.push(layer);
  return () => {
    const index = layers.indexOf(layer);
    if (index < 0) return;
    layers.splice(index, 1);
    if (layers.length === 0) window.removeEventListener("keydown", dispatchModalEscape);
  };
}

export function useModalLayer(kind: ModalLayerKind, onEscape: () => void): void {
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;
  useEffect(() => pushModalLayer(kind, () => onEscapeRef.current()), [kind]);
}
