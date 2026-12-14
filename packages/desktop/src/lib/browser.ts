import { createAtom } from "@tanstack/store";

// The session panel's browser (components/BrowserPanel) shows tabs of the
// user's own browser: the Thinkite extension there holds them, streams the
// one on screen, and reports its tab list; the app's server passes it all
// through (server/browser/relay.ts). The tabs are the browser's, so there is
// one set for the whole app, not one per chat session, and the extension is
// the one that knows them: this module only mirrors what it last said.

export interface BrowserTab {
  tabId: number;
  title: string;
  url: string;
  /** Opened by the app (closing it closes the tab) rather than lent by the
   *  user from their browser (closing it only gives it back). */
  created: boolean;
}

/** An alert / confirm / prompt / "leave this page?" of the tab on screen.
 *  The page is blocked until it is answered. */
export interface PageDialog {
  type: "alert" | "confirm" | "prompt" | "beforeunload";
  message: string;
  defaultPrompt: string;
}

export interface BrowserStatus {
  /** `connecting` until the server says; `no-extension` while no browser
   *  with the extension is connected. */
  link: "connecting" | "no-extension" | "ready";
  tabs: BrowserTab[];
  activeTabId: number | null;
  dialog: PageDialog | null;
}

/** What the extension needs to size and encode the stream. */
export interface StreamConfig {
  format: "jpeg" | "png";
  quality: number;
  fpsCap: number;
  /** The panel's size, CSS px: the tabs are laid out at it. */
  maxWidth: number;
  maxHeight: number;
  dpr: number;
  retina: boolean;
  syncViewport: boolean;
  screenshotFallback: boolean;
  focusEmulation: boolean;
}

/** The option list of a `<select>` the user pressed, which the browser
 *  never draws for a streamed tab. Positions are the page's CSS px. */
export interface SelectOffer {
  type: "select";
  tabId: number;
  id: number;
  x: number;
  y: number;
  width: number;
  height: number;
  selectedIndex: number;
  options: { label: string; disabled: boolean; group: string }[];
}

/** The part of the panel that draws frames (components/browser/stage). */
export interface BrowserViewer {
  config(): StreamConfig;
  /** One frame: uint32 header length, JSON header, image bytes. */
  frame(packet: ArrayBuffer): void;
  select(offer: SelectOffer): void;
  selectClosed(id: number): void;
}

const BLANK = "about:blank";
const START: BrowserStatus = {
  link: "connecting",
  tabs: [],
  activeTabId: null,
  dialog: null,
};

export const browserStatus = createAtom<BrowserStatus>(START);

/** Reads a `status` message; anything malformed in it is left out. */
export function parseStatus(msg: Record<string, unknown>): BrowserStatus {
  if (msg.disconnected === true) return { ...START, link: "no-extension" };
  const tabs = (Array.isArray(msg.tabs) ? msg.tabs : []).flatMap(
    (t: Partial<BrowserTab> | null): BrowserTab[] =>
      typeof t?.tabId === "number"
        ? [
            {
              tabId: t.tabId,
              title: typeof t.title === "string" ? t.title : "",
              url: typeof t.url === "string" ? t.url : "",
              created: t.created === true,
            },
          ]
        : [],
  );
  const activeTabId =
    typeof msg.activeTabId === "number" &&
    tabs.some((t) => t.tabId === msg.activeTabId)
      ? msg.activeTabId
      : null;
  const d = msg.dialog as Partial<PageDialog> | null | undefined;
  const dialog: PageDialog | null =
    activeTabId !== null && d != null && typeof d === "object"
      ? {
          type:
            d.type === "confirm" ||
            d.type === "prompt" ||
            d.type === "beforeunload"
              ? d.type
              : "alert",
          message: typeof d.message === "string" ? d.message : "",
          defaultPrompt:
            typeof d.defaultPrompt === "string" ? d.defaultPrompt : "",
        }
      : null;
  return { link: "ready", tabs, activeTabId, dialog };
}

// ---- The link to the app's server ----------------------------------------
// One socket for the window, opened at the first use and kept: the tab list
// stays current while the panel is hidden. Frames come only while a viewer
// is registered (`ui_ready`); `ui_gone` tells the extension to stop encoding.

let socket: WebSocket | null = null;
let viewer: BrowserViewer | null = null;
let retired = false;
/** A page asked for before the extension's tab list was known. */
let pendingPage: { url: string; reuse: "origin" | "url" } | null = null;

/** Send one message to the extension. Dropped while the link is down. */
export function sendToBrowser(message: object): void {
  if (socket?.readyState === WebSocket.OPEN)
    socket.send(JSON.stringify(message));
}

function announceViewer(): void {
  sendToBrowser(
    viewer !== null
      ? { type: "ui_ready", config: viewer.config() }
      : { type: "ui_gone" },
  );
}

function onControl(msg: Record<string, unknown>): void {
  switch (msg.type) {
    case "hello":
      // The extension (re)connected and asks who is watching.
      announceViewer();
      break;
    case "status": {
      const status = parseStatus(msg);
      browserStatus.set(status);
      if (pendingPage !== null && status.link !== "connecting") {
        const { url, reuse } = pendingPage;
        pendingPage = null;
        // No browser to show it in: the user's default browser has it.
        if (status.link === "ready") showNow(status, url, reuse);
        else window.open(url, "_blank");
      }
      break;
    }
    case "select":
      if (viewer !== null) viewer.select(msg as unknown as SelectOffer);
      else sendToBrowser({ type: "select", id: msg.id, index: null });
      break;
    case "selectClosed":
      viewer?.selectClosed(msg.id as number);
      break;
    case "error":
      console.warn(`[browser] ${String(msg.message)}`);
      break;
  }
}

/** Open the link if it is not open yet. No-op outside a window. */
export function connectBrowser(): void {
  if (socket !== null || retired || typeof WebSocket === "undefined") return;
  if (typeof location === "undefined") return;
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${scheme}://${location.host}/browser/ui`);
  ws.binaryType = "arraybuffer";
  socket = ws;
  ws.onopen = announceViewer;
  ws.onmessage = (event: MessageEvent<string | ArrayBuffer>) => {
    if (typeof event.data !== "string") {
      viewer?.frame(event.data);
      return;
    }
    try {
      onControl(JSON.parse(event.data) as Record<string, unknown>);
    } catch {
      // not a message of ours
    }
  };
  ws.onclose = () => {
    if (socket !== ws) return;
    socket = null;
    browserStatus.set(START);
    if (!retired) setTimeout(connectBrowser, 1000);
  };
}

// The server keeps one panel socket and a newer one replaces it, so a
// module instance that hot reload left behind must not reconnect.
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    retired = true;
    socket?.close();
  });
}

/** The stage is on screen: frames go to `v` until the returned function is
 *  called. */
export function watchBrowser(v: BrowserViewer): () => void {
  viewer = v;
  connectBrowser();
  announceViewer();
  return () => {
    if (viewer !== v) return;
    viewer = null;
    announceViewer();
  };
}

/** The stage's size or settings changed. */
export function pushStreamConfig(v: BrowserViewer): void {
  if (viewer === v) sendToBrowser({ type: "config", ...v.config() });
}

// ---- What the panel asks of the browser ----------------------------------

/** Open a tab in the user's browser (in the background there) at `url`, or
 *  blank, and show it. */
export function openBrowserTab(url = BLANK): void {
  sendToBrowser({ type: "tab", action: "create", url });
}

export function selectBrowserTab(tabId: number): void {
  sendToBrowser({ type: "tab", action: "activate", tabId });
}

/** Close a tab the app opened; give a lent one back to the user. */
export function closeBrowserTab(tabId: number): void {
  sendToBrowser({ type: "tab", action: "close", tabId });
}

/** Back, forward or reload in the tab on screen, or take it to `url`. */
export function navigateBrowser(
  action: "back" | "forward" | "reload" | "goto",
  url?: string,
): void {
  sendToBrowser({ type: "navigate", action, url });
}

/** Bring the tab on screen to the front in the user's own browser. */
export function showInBrowser(): void {
  sendToBrowser({ type: "focusChrome" });
}

const originOf = (url: string) => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};

/** What showing `url` takes, given the tabs the panel has. */
export function planPage(
  status: Pick<BrowserStatus, "tabs" | "activeTabId">,
  url: string,
  reuse: "origin" | "url",
):
  | { do: "nothing" }
  | { do: "select"; tabId: number }
  | { do: "goto" }
  | { do: "open" } {
  const origin = originOf(url);
  const same = status.tabs.find((t) =>
    reuse === "url" ? t.url === url : originOf(t.url) === origin,
  );
  if (same !== undefined)
    return same.tabId === status.activeTabId
      ? { do: "nothing" }
      : { do: "select", tabId: same.tabId };
  const active = status.tabs.find((t) => t.tabId === status.activeTabId);
  // Only a blank tab of the app's own is taken: a tab the user lent is
  // theirs, whatever it shows.
  if (active?.created && (active.url === BLANK || active.url === ""))
    return { do: "goto" };
  return { do: "open" };
}

function showNow(
  status: BrowserStatus,
  url: string,
  reuse: "origin" | "url",
): void {
  const plan = planPage(status, url, reuse);
  if (plan.do === "select") selectBrowserTab(plan.tabId);
  else if (plan.do === "goto") navigateBrowser("goto", url);
  else if (plan.do === "open") openBrowserTab(url);
}

/**
 * Show `url` without taking a page from the user: select the tab already
 * on its origin (no reload), else put it in place of the blank tab the
 * panel is on, else in a new tab. False when no browser is connected to
 * show it in.
 *
 * `reuse: "url"` selects only a tab at that very address: two links to one
 * site are two pages, where a server's links all show its one app.
 */
export function showBrowserPage(
  url: string,
  reuse: "origin" | "url" = "origin",
): boolean {
  connectBrowser();
  const status = browserStatus.get();
  if (status.link === "no-extension") return false;
  // Not known yet: decided when the first tab list arrives.
  if (status.link === "connecting") pendingPage = { url, reuse };
  else showNow(status, url, reuse);
  return true;
}

/**
 * What the address bar's text means: a URL as typed when it has a scheme;
 * `localhost` and bare IPs over http, other hosts over https; anything else
 * (spaces, no dot) a web search.
 */
export function addressToUrl(text: string): string {
  const t = text.trim();
  if (t === "") return BLANK;
  if (/^[a-z][a-z0-9+.-]*:/i.test(t) && !/^[^/]+:\d+/.test(t)) return t;
  if (/^(localhost|\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:]+\])(:\d+)?(\/|$)/i.test(t))
    return `http://${t}`;
  if (!/\s/.test(t) && /^[^/]+\.[a-z]{2,}(:\d+)?(\/|$)/i.test(t))
    return `https://${t}`;
  return `https://duckduckgo.com/?q=${encodeURIComponent(t)}`;
}
