import type { LaunchPreview, RuntimeProxyOption } from "../../src/shared/profile";

/**
 * The switches Playwright adds to every Chromium it launches. A process the panel spawns itself has to
 * pass them too: they decide how the profile directory is opened (password store, keychain, field
 * trials) and silence requests the browser makes on its own at startup. Playwright exports no builder
 * for them; chromiumLaunchArgs.test.ts compares this list with the installed version.
 */
export const PLAYWRIGHT_CHROMIUM_SWITCHES: readonly string[] = [
  "--disable-field-trial-config",
  "--disable-background-networking",
  "--disable-background-timer-throttling",
  "--disable-backgrounding-occluded-windows",
  "--disable-back-forward-cache",
  "--disable-breakpad",
  "--disable-component-extensions-with-background-pages",
  "--disable-component-update",
  "--no-default-browser-check",
  "--disable-default-apps",
  "--disable-dev-shm-usage",
  "--disable-edgeupdater",
  "--disable-extensions",
  `--disable-features=${[
    "AvoidUnnecessaryBeforeUnloadCheckSync",
    "DestroyProfileOnBrowserClose",
    "HttpsUpgrades",
    "HttpsFirstBalancedModeAutoEnable",
    "LensOverlay",
    "MediaRouter",
    "PaintHolding",
    "ThirdPartyStoragePartitioning",
    "AvoidCorsURLLoaderRestartOnRedirect",
    "TcpPortRandomizationWin",
    "OptimizationHints",
    "NetworkTimeServiceQuerying",
    "AimEnabled",
    "PreconnectToSearch",
    "msForceBrowserSignIn",
    "msEdgeUpdateLaunchServicesPreferredVersion",
  ].join(",")}`,
  "--enable-features=CDPScreenshotNewSurface,SkipListAccountsWithoutGaiaCookies",
  "--allow-pre-commit-input",
  "--disable-hang-monitor",
  "--disable-ipc-flooding-protection",
  "--disable-popup-blocking",
  "--disable-prompt-on-repost",
  "--disable-renderer-backgrounding",
  "--disable-updater-scheduler",
  "--force-color-profile=srgb",
  "--metrics-recording-only",
  "--no-first-run",
  "--password-store=basic",
  "--use-mock-keychain",
  "--no-service-autorun",
  "--disable-search-engine-choice-screen",
  "--unsafely-disable-devtools-self-xss-warnings",
  "--edge-skip-compat-layer-relaunch",
  "--disable-stack-profiler",
  "--disable-infobars",
  "--disable-sync",
  "--do-not-de-elevate",
];

/**
 * Profile switches a maintenance process must not inherit: it loads extensions and owns CDP itself, and
 * it must not visit anything. A page opened or restored here would be an extra headless visit with the
 * profile's own cookies, seconds before the visible browser makes the same one.
 */
const MAINTENANCE_OWNED_SWITCHES = new Set([
  "--load-extension",
  "--disable-extensions-except",
  "--no-startup-window",
  "--app",
  "--app-id",
  "--app-launch-url-for-shortcuts-menu-item",
  "--load-and-launch-app",
  "--restore-last-session",
  "--auto-open-devtools-for-tabs",
  "--remote-debugging-address",
  "--remote-debugging-pipe",
  "--remote-debugging-port",
]);

export type RegistrationPreflightArgsInput = {
  userDataDir: string;
  /** The launch the environment is about to get, from `buildLaunchPreview`. */
  launchOptions?: LaunchPreview["options"];
  /** The wrapper's `getDefaultStealthArgs()`: `--no-sandbox` and the fallback fingerprint. */
  wrapperArgs?: readonly string[];
  /** The identity stored for the profile, which the wrapper would pass as `--fingerprint`. */
  storedSeed?: string;
};

/**
 * The argv for the browser that rewrites extension registrations before the formal launch. It opens the
 * same profile seconds earlier, so it takes the same arguments in the same precedence: Playwright's
 * switches, the wrapper's defaults, the stored seed, the profile's own flags, then its proxy. Without
 * the proxy, anything the browser or an extension worker sends would leave from the host's real IP.
 *
 * An unreachable proxy would be quieter still, but the kernel checks its licence through
 * `--license-route` and exits when that fails, and an extension's one-time install handler, which can
 * run here, would lose its requests for good.
 */
export function buildRegistrationPreflightArgs(input: RegistrationPreflightArgsInput): string[] {
  const args = new Map<string, string>();
  const add = (arg: string): void => {
    args.set(switchName(arg), arg);
  };
  add(`--user-data-dir=${input.userDataDir}`);
  PLAYWRIGHT_CHROMIUM_SWITCHES.forEach(add);
  (input.wrapperArgs ?? ["--no-sandbox"]).forEach(add);
  if (input.storedSeed) add(`--fingerprint=${input.storedSeed}`);
  launchOptionArgs(input.launchOptions ?? {}).forEach(add);

  // Chromium also accepts a single dash, and ignores the case of a switch on Windows.
  for (const name of [...args.keys()]) {
    if (MAINTENANCE_OWNED_SWITCHES.has(name.replace(/^-+/, "--").toLowerCase())) args.delete(name);
  }
  add(`--user-data-dir=${input.userDataDir}`);
  add("--remote-debugging-address=127.0.0.1");
  add("--remote-debugging-port=0");
  add("--disable-extensions");
  add("--headless=new");
  return [...args.values(), "about:blank"];
}

/**
 * The timezone and locale a GeoIP launch leaves alone because the profile sets them, as an option or as
 * a raw flag. The wrapper turns such a flag into the option, so `--lang` alone also decides
 * `--fingerprint-locale`.
 */
export function explicitLaunchGeo(options: LaunchPreview["options"]): { timezone?: string; locale?: string } {
  const args = stringArgs(options);
  const flagValue = (...names: string[]): string | undefined => {
    const arg = args.find((candidate) => names.some((name) => candidate.startsWith(`${name}=`)));
    return arg?.slice(arg.indexOf("=") + 1);
  };
  const timezone = options.timezone || flagValue("--fingerprint-timezone");
  const locale = options.locale || flagValue("--lang", "--fingerprint-locale");
  return {
    ...(typeof timezone === "string" && timezone ? { timezone } : {}),
    ...(typeof locale === "string" && locale ? { locale } : {}),
  };
}

function stringArgs(options: LaunchPreview["options"]): string[] {
  return Array.isArray(options.args) ? options.args.filter((arg): arg is string => typeof arg === "string") : [];
}

function launchOptionArgs(options: LaunchPreview["options"]): string[] {
  const args = stringArgs(options);
  return [
    // Playwright refuses positional arguments; the wrapper replaces `auto` with a looked-up address or
    // drops it, and no page exists here that could use WebRTC.
    ...args.filter((arg) => arg.startsWith("-") && arg !== "--fingerprint-webrtc-ip=auto"),
    ...(typeof options.timezone === "string" ? [`--fingerprint-timezone=${options.timezone}`] : []),
    ...(typeof options.locale === "string"
      ? [`--lang=${options.locale}`, `--fingerprint-locale=${options.locale}`]
      : []),
    // The launch sets it on every page and extension worker through CDP, which nothing does here.
    ...(typeof options.userAgent === "string" ? [`--user-agent=${options.userAgent}`] : []),
    ...proxyArgs(options.proxy as string | RuntimeProxyOption | undefined),
  ];
}

function proxyArgs(proxy: string | RuntimeProxyOption | undefined): string[] {
  if (!proxy) return [];
  if (typeof proxy === "string") return [`--proxy-server=${proxy}`];
  let server = proxy.server;
  if (proxy.username) {
    // The kernel reads inline credentials from --proxy-server, as the wrapper passes them.
    const url = new URL(server);
    url.username = encodeURIComponent(proxy.username);
    if (proxy.password) url.password = encodeURIComponent(proxy.password);
    server = url.href.replace(/\/$/, "");
  }
  return [`--proxy-server=${server}`, ...(proxy.bypass ? [`--proxy-bypass-list=${proxy.bypass}`] : [])];
}

function switchName(arg: string): string {
  return arg.split("=", 1)[0] ?? arg;
}
