import type { BrowserContext } from "playwright-core";

type ContextCloseAttempts = {
  close: () => Promise<void>;
  restartClose: () => Promise<void>;
};

/**
 * The first close and the retry a second Stop asks for. They cannot be the same call: a repeated
 * `context.close()` returns at once because the context is already closing, whether or not the browser
 * ever exits. Closing the browser itself settles only when it has disconnected.
 */
export function contextCloseAttempts(context: Pick<BrowserContext, "browser" | "close">): ContextCloseAttempts {
  return {
    close: () => context.close(),
    restartClose: async () => {
      const browser = context.browser();
      if (!browser) throw new Error("the browser that owns this context is not available to confirm its exit");
      await browser.close();
    },
  };
}

/**
 * The event that proves the browser behind a context has exited. A persistent context closes with its
 * browser. An ephemeral one is disposed first and reports "close" while the browser may still be
 * shutting down, so there only the browser's own disconnect counts.
 */
export function browserExitEvent(
  context: BrowserContext,
  mode: "persistent" | "ephemeral",
): { target: object; event: string } {
  if (mode === "ephemeral") {
    try {
      const browser = context.browser();
      if (browser) return { target: browser, event: "disconnected" };
    } catch {
      // The wrapper throws from every call after a licence denial; that browser is already exiting.
    }
  }
  return { target: context, event: "close" };
}

type LastPageOptions = {
  /** How long the browser has to stay without a page before it counts as closed by the user. */
  graceMs: number;
  onEmpty: () => void;
};

/**
 * Reports, once, that the user closed the last window. Chromium outlives its windows when it is driven
 * over a DevTools pipe and on macOS, so neither the context nor the process closes by itself then.
 *
 * Having no page is not enough on its own. A tab may be replaced, a popup is announced only when its
 * first response arrives, and another DevTools client can own pages in a browser context Playwright does
 * not show here. So the state has to last for the grace period, and the browser itself has to confirm it.
 */
export function watchLastPageClosed(context: BrowserContext, options: LastPageOptions): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let openedPages = 0;
  let finished = false;

  const cancel = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  };
  const scheduleWhenEmpty = () => {
    if (finished || timer || pageCount(context) !== 0) return;
    timer = setTimeout(() => {
      timer = undefined;
      void confirmEmpty();
    }, options.graceMs);
    timer.unref();
  };
  const confirmEmpty = async () => {
    const openedBefore = openedPages;
    // An unanswered question is not a confirmation: look again after another grace period.
    const pageElsewhere = await browserHasPage(context).catch(() => true);
    if (finished || openedPages !== openedBefore || pageCount(context) !== 0) return;
    if (pageElsewhere) {
      scheduleWhenEmpty();
      return;
    }
    finished = true;
    options.onEmpty();
  };

  context.on("page", (page) => {
    openedPages += 1;
    cancel();
    page.once("close", scheduleWhenEmpty);
  });
  context.once("close", () => {
    finished = true;
    cancel();
  });
  for (const page of context.pages()) page.once("close", scheduleWhenEmpty);
  scheduleWhenEmpty();
}

/** Undefined once the wrapper throws, as it does for every call after a licence denial. */
function pageCount(context: BrowserContext): number | undefined {
  try {
    return context.pages().length;
  } catch {
    return undefined;
  }
}

async function browserHasPage(context: BrowserContext): Promise<boolean> {
  const browser = context.browser();
  if (!browser) return true;
  const session = await browser.newBrowserCDPSession();
  try {
    const { targetInfos } = await session.send("Target.getTargets");
    return targetInfos.some((target) => target.type === "page" && !isBrowserInterfaceUrl(target.url));
  } finally {
    await session.detach().catch(() => undefined);
  }
}

/** Parts of the browser's own window that Chromium lists as pages and may preload without a window. */
function isBrowserInterfaceUrl(url: string): boolean {
  return /^chrome:\/\/[^/]+\.top-chrome(\/|$)/.test(url);
}
