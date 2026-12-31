/**
 * A DOM just large enough for react-dom/client, for tests of what happens while someone types.
 *
 * The project has no DOM library, and static markup cannot show a keystroke, a blur or an unmount. This
 * implements the tree, event propagation, focus and input values and nothing else: no layout, no CSS,
 * no HTML parsing. Focus follows the caller, so a test decides whether a click moves it (it does not on
 * a button in Safari's engine).
 */
import { registerHooks } from "node:module";
import type { ReactNode } from "react";

// Vite turns these imports into URLs; Node refuses them. Only `import()` made after this module ran is
// covered, because static imports are resolved first.
registerHooks({
  load(url, context, nextLoad) {
    return /\.(?:css|svg)$/.test(url)
      ? { format: "module", shortCircuit: true, source: `export default ${JSON.stringify(url)};` }
      : nextLoad(url, context);
  },
});

type Listener = { capture: boolean; handler: (event: FakeEvent) => void; type: string };

class FakeEvent {
  bubbles: boolean;
  cancelable = true;
  currentTarget: FakeTarget | null = null;
  defaultPrevented = false;
  eventPhase = 0;
  stopped = false;
  target: FakeTarget | null = null;
  timeStamp = Date.now();
  type: string;
  constructor(type: string, init: Record<string, unknown> = {}) {
    this.type = type;
    this.bubbles = init.bubbles !== false;
    Object.assign(this, init);
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this.stopped = true; }
}

class FakeTarget {
  private listeners: Listener[] = [];
  parentNode: FakeNode | null = null;
  addEventListener(type: string, handler: Listener["handler"], options?: boolean | { capture?: boolean }) {
    this.listeners.push({ capture: typeof options === "object" ? Boolean(options.capture) : Boolean(options), handler, type });
  }
  removeEventListener(type: string, handler: Listener["handler"], options?: boolean | { capture?: boolean }) {
    const capture = typeof options === "object" ? Boolean(options.capture) : Boolean(options);
    this.listeners = this.listeners.filter((item) => item.type !== type || item.handler !== handler || item.capture !== capture);
  }
  dispatchEvent(event: FakeEvent): boolean {
    event.target = this;
    const path: FakeTarget[] = [];
    for (let node: FakeTarget | null = this; node; node = node.parentNode) path.push(node);
    if (path.at(-1) === document as unknown) path.push(window as unknown as FakeTarget);
    const run = (node: FakeTarget, capture: boolean) => {
      event.currentTarget = node;
      for (const item of [...node.listeners]) {
        if (item.type === event.type && item.capture === capture) item.handler.call(node, event);
      }
    };
    for (const node of [...path].reverse()) if (!event.stopped) run(node, true);
    for (const node of event.bubbles ? path : path.slice(0, 1)) if (!event.stopped) run(node, false);
    return !event.defaultPrevented;
  }
}

class FakeNode extends FakeTarget {
  static readonly DOCUMENT_NODE = 9;
  childNodes: FakeNode[] = [];
  nodeName: string;
  nodeType: number;
  nodeValue: string | null = null;
  constructor(nodeType: number, nodeName: string) {
    super();
    this.nodeType = nodeType;
    this.nodeName = nodeName;
  }
  get ownerDocument() { return document; }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild(): FakeNode | null { return this.childNodes.at(-1) ?? null; }
  get nextSibling(): FakeNode | null {
    const siblings = this.parentNode?.childNodes ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  get parentElement() { return this.parentNode; }
  get isConnected() { return (document as unknown as FakeNode).contains(this); }
  get data() { return this.nodeValue; }
  set data(value) { this.nodeValue = value; }
  get textContent(): string { return this.nodeValue ?? this.childNodes.map((child) => child.textContent).join(""); }
  set textContent(value: string) {
    if (this.nodeType === 3) { this.nodeValue = value; return; }
    for (const child of [...this.childNodes]) this.removeChild(child);
    if (value) this.appendChild(text(value));
  }
  appendChild(child: FakeNode) { return this.insertBefore(child, null); }
  insertBefore(child: FakeNode, before: FakeNode | null) {
    child.parentNode?.removeChild(child);
    this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, child);
    child.parentNode = this;
    return child;
  }
  removeChild(child: FakeNode) {
    // Like the engines, no blur event: the focused element is simply gone.
    if (child.contains(focused)) focused = null;
    this.childNodes.splice(this.childNodes.indexOf(child), 1);
    child.parentNode = null;
    return child;
  }
  contains(other: unknown): boolean {
    for (let node = other as FakeNode | null; node; node = node.parentNode) if (node === this) return true;
    return false;
  }
}

function text(value: string) {
  const node = new FakeNode(3, "#text");
  node.nodeValue = value;
  return node;
}

let focused: FakeElement | null = null;

class FakeElement extends FakeNode {
  attributes = new Map<string, string>();
  checked = false;
  dataset: Record<string, string> = {};
  disabled = false;
  hidden = false;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style: Record<string, unknown> = { setProperty(name: string, value: string) { this[name] = value; } };
  tagName: string;
  type = "";
  constructor(tag: string) {
    super(1, tag.toUpperCase());
    this.tagName = tag.toUpperCase();
  }
  get className() { return this.attributes.get("class") ?? ""; }
  setAttribute(name: string, value: unknown) { this.attributes.set(name, String(value)); }
  setAttributeNS(_namespace: string, name: string, value: unknown) { this.setAttribute(name, value); }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  hasAttribute(name: string) { return this.attributes.has(name); }
  removeAttribute(name: string) { this.attributes.delete(name); }
  /** Queries find nothing: the callers look for forms and autofocus marks these tests do not render. */
  closest() { return null; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  focus() {
    if (focused === this) return;
    const previous = focused;
    focused = this;
    if (previous) leave(previous, this);
    this.dispatchEvent(new FakeEvent("focusin", { relatedTarget: previous }));
  }
  blur() {
    if (focused !== this) return;
    focused = null;
    leave(this, null);
  }
}

function leave(element: FakeElement, next: FakeElement | null) {
  element.dispatchEvent(new FakeEvent("focusout", { relatedTarget: next }));
}

/** React tracks `value` through the prototype's accessor, so it has to live there. */
class FakeField extends FakeElement {
  private current = "";
  selectionEnd = 0;
  selectionStart = 0;
  type = "text";
  get value() { return this.current; }
  set value(next: string) { this.current = String(next); }
  /** A textarea's default is its text, and React only sets the first value when the two agree. */
  get defaultValue() { return this.textContent; }
  set defaultValue(next: string) { this.textContent = String(next); }
}

class FakeDocument extends FakeNode {
  body!: FakeElement;
  documentElement!: FakeElement;
  head!: FakeElement;
  /** React probes for this to choose between `input` events and its fallback for old browsers. */
  oninput = null;
  constructor() { super(FakeNode.DOCUMENT_NODE, "#document"); }
  get activeElement() { return focused ?? this.body; }
  get defaultView() { return window; }
  createElement(tag: string) { return tag === "input" || tag === "textarea" ? new FakeField(tag) : new FakeElement(tag); }
  createElementNS(_namespace: string, tag: string) { return new FakeElement(tag); }
  createTextNode(value: string) { return text(value); }
  getElementById(id: string) { return findAll((element) => element.getAttribute("id") === id)[0] ?? null; }
}

export type TestElement = HTMLElement & { value: string };

function install() {
  if (typeof document !== "undefined") throw new Error("reactDom test helper needs a process without a DOM.");
  const fakeDocument = new FakeDocument();
  // What the components and Radix read both from `window` and as bare globals.
  const shared = {
    Node: FakeNode,
    HTMLElement: FakeElement,
    HTMLFormElement: class {},
    // Radix creates an observer even when the control has no enclosing fieldset.
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    cancelAnimationFrame: (id: NodeJS.Timeout) => clearTimeout(id),
    document: fakeDocument,
    getComputedStyle: () => ({}),
    localStorage: { getItem: () => null, setItem: () => undefined },
    requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
  };
  const fakeWindow = Object.assign(new FakeTarget(), shared, {
    HTMLIFrameElement: class {},
    clearInterval,
    clearTimeout,
    getSelection: () => ({ anchorNode: null, anchorOffset: 0, focusNode: null, focusOffset: 0 }),
    history: { pushState: () => undefined, replaceState: () => undefined },
    location: { hash: "", href: "http://127.0.0.1/", origin: "http://127.0.0.1", protocol: "http:" },
    matchMedia: () => ({ addEventListener: () => undefined, matches: false, removeEventListener: () => undefined }),
    setInterval,
    setTimeout,
  });
  for (const [name, value] of Object.entries({ ...shared, IS_REACT_ACT_ENVIRONMENT: true, window: fakeWindow })) {
    Object.defineProperty(globalThis, name, { configurable: true, value, writable: true });
  }
  fakeDocument.documentElement = fakeDocument.createElement("html");
  fakeDocument.head = fakeDocument.createElement("head");
  fakeDocument.body = fakeDocument.createElement("body");
  fakeDocument.appendChild(fakeDocument.documentElement);
  fakeDocument.documentElement.appendChild(fakeDocument.head);
  fakeDocument.documentElement.appendChild(fakeDocument.body);
}

install();
// After the globals: react-dom decides at load time whether it runs in a browser.
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");

let unmountPrevious: (() => Promise<void>) | undefined;

export async function mount(node: ReactNode) {
  // A test that failed half-way must not leave its fields to be found by the next one.
  await unmountPrevious?.();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(node));
  async function unmount() {
    unmountPrevious = undefined;
    await act(async () => root.unmount());
    container.parentNode?.removeChild(container);
  }
  unmountPrevious = unmount;
  return { container, render: (next: ReactNode) => act(async () => root.render(next)), unmount };
}

export function findAll(match: (element: TestElement) => boolean, root: Node = document.body): TestElement[] {
  const found: TestElement[] = [];
  for (const child of root.childNodes) {
    if (child.nodeType === 1 && match(child as TestElement)) found.push(child as TestElement);
    found.push(...findAll(match, child));
  }
  return found;
}

export function find(match: (element: TestElement) => boolean, root?: Node): TestElement {
  const found = findAll(match, root);
  if (found.length !== 1) throw new Error(`Expected one matching element, found ${found.length}.`);
  return found[0]!;
}

export const byTag = (tag: string) => (element: TestElement) => element.tagName === tag.toUpperCase();
export const byText = (tag: string, label: string) => (element: TestElement) => byTag(tag)(element) && element.textContent === label;

function fire(target: EventTarget, type: string, init: Record<string, unknown> = {}) {
  const event = new FakeEvent(type, init);
  (target as unknown as FakeTarget).dispatchEvent(event);
  return event;
}

export const focus = (element: TestElement) => act(async () => element.focus());
export const blur = (element: TestElement) => act(async () => element.blur());
/** Another window takes the keyboard: the element hears a blur but stays the document's active element. */
export const switchWindow = (element: TestElement) => act(async () => { fire(element, "focusout", { relatedTarget: null }); });

/** Replaces the field's text the way one edit does; `inputType: null` is a spinner step. */
export async function edit(field: TestElement, value: string, inputType: string | null = "insertText") {
  await act(async () => {
    field.focus();
    Reflect.set(Object.getPrototypeOf(field), "value", value, field);
    fire(field, "input", { inputType });
  });
}

/** Appends one character at a time to whatever the field shows, which is what exposes a rewritten value. */
export async function type(field: TestElement, characters: string) {
  for (const character of characters) await edit(field, field.value + character);
}

export async function press(target: EventTarget, key: string) {
  let event!: FakeEvent;
  await act(async () => { event = fire(target, "keydown", { isComposing: false, key }); });
  return event;
}

/**
 * A mouse click. `safari` leaves a button unfocused and takes focus away from whatever had it, unless
 * the handler prevented the default of the mouse press.
 */
export async function click(element: TestElement, { safari = false } = {}) {
  await act(async () => {
    const down = fire(element, "mousedown", { button: 0 });
    if (down.defaultPrevented) return;
    if (safari) (document.activeElement as HTMLElement | null)?.blur();
    else element.focus();
  });
  // The list may have closed on blur; a removed option never receives the click.
  if (!element.isConnected) return false;
  await act(async () => { fire(element, "click", { button: 0 }); });
  return true;
}

export const doubleClick = (element: TestElement) => act(async () => { fire(element, "dblclick", { button: 0 }); });

export const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
