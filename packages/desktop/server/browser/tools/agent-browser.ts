// The agent's hold on the user's browser: one stock Playwright connection
// through the bridge (../bridge.ts), the table of tabs and who opened each,
// the wait for a page to go quiet, and the snapshot a later diff compares
// with. The tools in ./plain.ts are thin handlers on top of this.
//
// No agent-written code runs in this process: `browser_evaluate` runs its
// code in the page.

import type {
  Browser,
  BrowserContext,
  Locator,
  Page,
  Request,
} from "playwright-core";
import { compact, type SnapshotOptions } from "./snapshot";

/** Characters of one tool result. */
const RESULT_LIMIT = 12_000;
const ACTION_TIMEOUT_MS = 10_000;
const NAVIGATION_TIMEOUT_MS = 30_000;
/** Above every limit a tool sets itself; catches what has none (evaluate). */
const CALL_TIMEOUT_MS = 45_000;
/** A page counts as settled when network and DOM have both been quiet this
 *  long. */
const QUIET_MS = 120;
// Requests whose answers can change what a snapshot shows. Images, media,
// fonts and beacons are not waited for.
const CONTENT_REQUESTS = new Set([
  "document",
  "xhr",
  "fetch",
  "script",
  "stylesheet",
]);
// A request that has been open this long no longer holds a snapshot back.
// Some never end as far as Playwright can tell (a worker's script request on
// github.com stays "in flight" for good), others are long polls.
const SLOW_REQUEST_MS = 1500;
const DEFAULT_IDLE_MS = 60_000;
/** The box Playwright draws around the element of an action. */
const ACTION_HIGHLIGHT =
  "outline: 2px solid rgba(37, 99, 235, 0.9); background: rgba(37, 99, 235, 0.12); border-radius: 4px;";
/** The dot under the tip of Playwright's pointer, at the place a click will
 *  land. The pointer is a black arrow that reads as the person's own mouse;
 *  the dot is what says it is the agent's. It fades with the box, before the
 *  click itself. */
const ACTION_POINT =
  "width: 28px; height: 28px; border-radius: 50%; outline: 2px solid rgba(37, 99, 235, 0.9); background: rgba(37, 99, 235, 0.35);";
/** Who opened a tab when a call carries no session id. */
const NO_SESSION = "";

/** What the tools need of the relay (../relay.ts). */
export interface BrowserLink {
  /** Whether the extension in the user's browser is connected. */
  connected(): boolean;
  /** Whether the user lets the agent use it. */
  allowed(): boolean;
  /** The bridge's address for one CDP client, token included. */
  endpoint(): string;
  /** An action in a page starts (true) or has ended: see the bridge's
   *  `setActing`. */
  acting(on: boolean): void;
}

export interface AgentBrowserOptions {
  /** `host:port` of the app's own pages: never opened in a tab. */
  ownHosts: string[];
  /** Leave the browser after this long without a call; 0 stays connected. */
  idleMs?: number;
  /**
   * Show the person what the agent does: before each action Playwright
   * draws a pointer (or a box around the element) IN THE PAGE for this
   * long, then acts. It is part of the page, so the panel's stream shows
   * it; the cost is that the page's DOM is touched and every action takes
   * this much longer. 0 or absent: off.
   */
  showActionsMs?: number;
  log?: (message: string) => void;
}

export interface ToolResult {
  text: string;
  isError?: boolean;
}

export type Handler = (
  browser: AgentBrowser,
  args: Record<string, unknown>,
) => Promise<string>;

interface Watch {
  /** Open content requests, and when each started. */
  inflight: Map<Request, number>;
  lastNetwork: number;
  /** Documents loaded in the tab so far. */
  documents: number;
}

interface Baseline {
  /** The part of the page it covers: "" for all of it. */
  key: string;
  document: number;
  labels: string[];
}

export type SnapshotRequest = SnapshotOptions & {
  /** Only this part of the page: a ref or a selector. */
  within?: string;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Runs in the page: resolves true once the document has been parsed and
// nothing was added, removed or retyped for `quietMs`; false at `capMs`.
// Attribute changes are not watched: animations and hover styles would never
// let it finish.
const DOM_QUIET = ([quietMs, capMs]: [number, number]) =>
  new Promise<boolean>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (quiet: boolean) => {
      observer.disconnect();
      clearTimeout(timer);
      clearTimeout(cap);
      resolve(quiet);
    };
    const restart = () => {
      clearTimeout(timer);
      if (document.readyState !== "loading")
        timer = setTimeout(() => finish(true), quietMs);
    };
    const observer = new MutationObserver(restart);
    observer.observe(document, {
      subtree: true,
      childList: true,
      characterData: true,
    });
    document.addEventListener("DOMContentLoaded", restart, { once: true });
    restart();
    const cap = setTimeout(() => finish(false), capMs);
  });

function withTimeout<T, U>(
  promise: Promise<T>,
  ms: number,
  onTimeout: () => U,
): Promise<T | U> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        resolve(onTimeout());
      } catch (error) {
        reject(error);
      }
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function cut(text: string): string {
  if (text.length <= RESULT_LIMIT) return text;
  return `${text.slice(0, RESULT_LIMIT)}\n[cut: ${text.length - RESULT_LIMIT} more characters. Ask for less: a snapshot with find / within, or a slice of the text.]`;
}

function describeError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const lines = text.split("\n");
  const hint = /aria-ref=/.test(text)
    ? "\n[that ref is no longer on the page: take a new snapshot and use the ref it shows]"
    : /Timeout|timed out/i.test(text)
      ? "\n[if the page opened a JavaScript dialog (alert / confirm / prompt), the user has to answer it in Thinkite before the tab goes on]"
      : "";
  return (
    lines.slice(0, 8).join("\n").slice(0, 900) +
    (lines.length > 8 ? "\n…" : "") +
    hint
  );
}

const isRef = (text: string) => /^(f\d+)?e\d+$/.test(text);

export class AgentBrowser {
  private readonly log: (message: string) => void;
  private readonly idleMs: number;
  private link: BrowserLink | null = null;
  private browser: Browser | null = null;
  private ctx: BrowserContext | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private inCall = false;
  /** Actions running: more than one only when a call that ran into its
   *  time limit is still finishing while the next one acts. */
  private actions = 0;
  private nextId = 1;
  private readonly ids = new Map<Page, string>();
  private readonly pages = new Map<string, Page>();
  // The session that opened a tab. Known only for the life of one
  // connection: after a reconnect every tab counts as the user's, so none
  // is closed by mistake.
  private readonly owners = new Map<Page, string>();
  private readonly watch = new Map<Page, Watch>();
  private readonly baselines = new Map<Page, Baseline>();
  /** The session whose call is running. */
  private caller = NO_SESSION;
  /** Tabs that appeared during the call that is running. */
  opened: Page[] = [];

  constructor(private readonly options: AgentBrowserOptions) {
    this.log = options.log ?? (() => undefined);
    this.idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
  }

  /** The relay exists only once the app's own http server does; the tools
   *  are handed over before that. */
  attach(link: BrowserLink): void {
    this.link = link;
  }

  get context(): BrowserContext {
    if (!this.ctx) throw new Error("Not connected to the browser.");
    return this.ctx;
  }

  /** One call at a time: two actions in one tab would trip over each other. */
  call(
    handler: Handler,
    args: Record<string, unknown>,
    sessionID: string | undefined,
  ): Promise<ToolResult> {
    const run = async (): Promise<ToolResult> => {
      clearTimeout(this.idleTimer);
      this.inCall = true;
      this.caller = sessionID ?? NO_SESSION;
      this.opened = [];
      try {
        await this.ensure();
        const text = await withTimeout(
          handler(this, args),
          CALL_TIMEOUT_MS,
          () => {
            throw new Error(`timed out after ${CALL_TIMEOUT_MS / 1000} s`);
          },
        );
        return { text: cut(text) };
      } catch (error) {
        return { text: `error: ${describeError(error)}`, isError: true };
      } finally {
        this.inCall = false;
        this.restIfIdle();
      }
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async ensure(): Promise<void> {
    if (this.link?.connected() && !this.link.allowed())
      throw new Error(
        `The user has not let you use their browser. Ask them to open a new tab in Thinkite's browser panel and turn on "Let the agent use your browser" there, then try again.`,
      );
    if (this.browser?.isConnected()) return;
    if (!this.link?.connected())
      throw new Error(
        "The user's browser is not connected to Thinkite. Ask the user to open Chrome or Edge with the Thinkite extension installed (it connects by itself), then try again.",
      );
    this.forget();
    // Loaded on first use: most sessions never touch the browser.
    const { chromium } = await import("playwright-core");
    const browser = await chromium.connectOverCDP(this.link.endpoint(), {
      timeout: 15_000,
    });
    const context = browser.contexts()[0];
    if (!context) {
      await browser.close().catch(() => undefined);
      throw new Error("The browser connection has no context.");
    }
    this.browser = browser;
    this.ctx = context;
    context.setDefaultTimeout(ACTION_TIMEOUT_MS);
    context.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
    for (const page of context.pages()) this.track(page, undefined);
    // A tab that appears while a call is running was opened by that call
    // (a new tab, a popup); otherwise by the user.
    context.on("page", (page) => {
      if (this.inCall) this.opened.push(page);
      this.track(page, this.inCall ? this.caller : undefined);
    });
    browser.on("disconnected", () => {
      if (this.browser === browser) this.forget();
    });
  }

  private forget(): void {
    this.browser = null;
    this.ctx = null;
    this.ids.clear();
    this.pages.clear();
    this.owners.clear();
    this.watch.clear();
    this.baselines.clear();
  }

  /** `owner`: the session that opened the tab; undefined for the user's. */
  private track(page: Page, owner: string | undefined): string {
    const known = this.ids.get(page);
    if (known) {
      if (owner !== undefined) this.owners.set(page, owner);
      return known;
    }
    const id = `t${this.nextId++}`;
    this.ids.set(page, id);
    this.pages.set(id, page);
    if (owner !== undefined) this.owners.set(page, owner);
    if (this.options.showActionsMs)
      page.screencast
        .showActions({
          cursor: "pointer",
          duration: this.options.showActionsMs,
          style: {
            title: "display: none",
            highlight: ACTION_HIGHLIGHT,
            point: ACTION_POINT,
          },
        })
        .catch(() => undefined);
    const watch: Watch = { inflight: new Map(), lastNetwork: 0, documents: 0 };
    this.watch.set(page, watch);
    const ended = (request: Request) => {
      if (watch.inflight.delete(request)) watch.lastNetwork = Date.now();
    };
    page.on("request", (request) => {
      if (!CONTENT_REQUESTS.has(request.resourceType())) return;
      watch.inflight.set(request, Date.now());
      watch.lastNetwork = Date.now();
    });
    page.on("requestfinished", ended);
    page.on("requestfailed", ended);
    page.on("domcontentloaded", () => {
      watch.documents++;
    });
    page.on("close", () => {
      this.watch.delete(page);
      this.ids.delete(page);
      this.pages.delete(id);
      this.owners.delete(page);
      this.baselines.delete(page);
    });
    return id;
  }

  /**
   * Runs something that presses or types in a page. A tab that is not on
   * screen is hidden to its page, and Playwright's actions wait for
   * animation frames a hidden page never gets; for as long as `run` takes,
   * the tabs it touches are kept visible to their pages.
   */
  async acting<T>(run: () => Promise<T>): Promise<T> {
    if (this.actions++ === 0) this.link?.acting(true);
    try {
      return await run();
    } finally {
      if (--this.actions === 0) this.link?.acting(false);
    }
  }

  /** A new tab, the calling session's own. */
  async newPage(): Promise<Page> {
    const page = await this.context.newPage();
    this.track(page, this.caller);
    return page;
  }

  /** Whether the session whose call is running opened this tab. */
  isMine(page: Page): boolean {
    return this.owners.get(page) === this.caller;
  }

  /** In the words a tab list uses. */
  ownerOf(page: Page): string {
    const owner = this.owners.get(page);
    if (owner === undefined) return "the user's";
    return owner === this.caller ? "opened by you" : "another session's";
  }

  idOf(page: Page): string {
    return this.ids.get(page) ?? "tab";
  }

  allPages(): Page[] {
    return [...this.pages.values()];
  }

  pageFor(tab: unknown): Page {
    const page = this.pages.get(String(tab));
    if (!page)
      throw new Error(
        `There is no tab "${String(tab)}". Tabs: ${[...this.pages.keys()].join(", ") || "none"}.`,
      );
    return page;
  }

  /** An address a tool may open: http(s), and not the app itself. */
  webAddress(input: unknown): string {
    let text = String(input).trim();
    if (!/^[a-z][a-z0-9+.-]*:/i.test(text)) text = `https://${text}`;
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      throw new Error(`"${String(input)}" is not an address.`);
    }
    if (url.protocol !== "http:" && url.protocol !== "https:")
      throw new Error(
        `Only http and https addresses can be opened, not ${url.protocol}`,
      );
    if (this.options.ownHosts.includes(url.host))
      throw new Error(
        `${url.host} is Thinkite itself, not a page to open in the browser.`,
      );
    return url.href;
  }

  /** The line a result starts with. A tab that is not the caller's is shown
   *  by where it is and nothing more: its title can carry an account name
   *  or a subject line, and the query part of its address what the user
   *  typed. The agent reads such a tab only when asked to work in it. */
  async describe(page: Page): Promise<string> {
    const id = this.idOf(page);
    if (page.isClosed()) return `${id} (closed)`;
    let address = page.url();
    let title = "";
    if (this.isMine(page)) {
      title = await withTimeout(page.title(), 1500, () => "").catch(() => "");
    } else {
      try {
        const url = new URL(address);
        address = `${url.origin}${url.pathname}${url.search || url.hash ? " (…)" : ""}`;
      } catch {}
    }
    if (address.length > 200) address = `${address.slice(0, 199)}…`;
    return `${id} — ${address}${title ? ` ("${title.slice(0, 80).trim()}")` : ""}`;
  }

  /**
   * Waits until the page has gone quiet: for QUIET_MS no content request
   * started or ended and nothing was added to or removed from the DOM, and
   * no content request younger than SLOW_REQUEST_MS is still open. Gives up
   * at `capMs`. Returns whether it got there.
   */
  async settle(page: Page, capMs: number): Promise<boolean> {
    const deadline = Date.now() + capMs;
    while (!page.isClosed()) {
      const left = deadline - Date.now();
      if (left <= 0) return false;
      // false: the DOM kept changing until the cap. null: the document went
      // away under us (a navigation), or the page does not answer (a
      // JavaScript dialog is open).
      const domQuiet = await withTimeout(
        page.evaluate(DOM_QUIET, [QUIET_MS, left] as [number, number]),
        left + 300,
        () => null,
      ).catch(() => null);
      if (domQuiet === false) return false;
      const watch = this.watch.get(page);
      const now = Date.now();
      const networkQuiet =
        !watch ||
        (now - watch.lastNetwork >= QUIET_MS &&
          [...watch.inflight.values()].every(
            (startedAt) => now - startedAt >= SLOW_REQUEST_MS,
          ));
      if (domQuiet && networkQuiet) return true;
      await sleep(Math.min(60, Math.max(0, deadline - Date.now())));
    }
    return false;
  }

  /** How many documents the tab has loaded: tells a new page from a change
   *  of the same one. */
  documentsOf(page: Page): number {
    return this.watch.get(page)?.documents ?? 0;
  }

  locate(page: Page, refOrSelector: string): Locator {
    return isRef(refOrSelector)
      ? page.getByRef(refOrSelector)
      : page.locator(refOrSelector).first();
  }

  async snapshot(page: Page, options: SnapshotRequest = {}): Promise<string> {
    let raw: string;
    if (options.within) {
      raw = await this.locate(page, String(options.within)).ariaSnapshot({
        mode: "ai",
      });
      // Playwright resolves refs against its latest snapshot only, and a
      // partial one forgets the rest of the page (a ref outside the part
      // stops resolving). Refs keep their numbers, so one more full snapshot
      // brings them all back.
      await page.ariaSnapshot({ mode: "ai" }).catch(() => undefined);
    } else {
      raw = await page.ariaSnapshot({ mode: "ai" });
    }
    // What a later diff compares with: the nodes of this part of this
    // document, whatever was filtered out of the answer. A snapshot of an
    // earlier document in the tab is no baseline: everything would count as
    // changed.
    const key = String(options.within ?? "");
    const document = this.documentsOf(page);
    const previous = this.baselines.get(page);
    const comparable =
      previous !== undefined &&
      previous.key === key &&
      previous.document === document;
    const result = compact(
      raw,
      options,
      comparable ? previous.labels : undefined,
    );
    this.baselines.set(page, { key, document, labels: result.labels });
    const note =
      options.diff && !comparable
        ? "\n[nothing to compare with yet: this is the full snapshot]"
        : "";
    return result.text + note;
  }

  /** Makes sure a diff after the next action has the page as it is now to
   *  compare with. */
  async baseline(page: Page): Promise<void> {
    const last = this.baselines.get(page);
    if (last?.key === "" && last.document === this.documentsOf(page)) return;
    await this.snapshot(page, {}).catch(() => undefined);
  }

  /** The baseline no longer describes the tab (back / forward may bring a
   *  page back without a load event). */
  dropBaseline(page: Page): void {
    this.baselines.delete(page);
  }

  /** The line of the last snapshot that carries this ref, without the ref. */
  lineOf(page: Page, ref: string): string | undefined {
    return this.baselines
      .get(page)
      ?.labels.find((label) => label.includes(`[ref=${ref}]`))
      ?.replace(/\s*\[ref=[^\]]+\]/, "")
      .slice(0, 120);
  }

  /**
   * While connected, Playwright is attached to every tab the app holds, the
   * user's included (Runtime.enable and the rest). So after `idleMs` without
   * a call the connection is given up and made again on the next call. Not
   * while an agent has tabs of its own: whose they are is known only for
   * the life of a connection.
   */
  private restIfIdle(): void {
    clearTimeout(this.idleTimer);
    if (!this.idleMs) return;
    this.idleTimer = setTimeout(() => {
      if (this.inCall || !this.browser?.isConnected()) return;
      if (this.owners.size > 0) return this.restIfIdle();
      this.log(
        `browser tools idle for ${this.idleMs} ms with no agent tabs: leaving the browser until the next call`,
      );
      this.browser.close().catch(() => undefined);
    }, this.idleMs);
    this.idleTimer.unref?.();
  }

  async close(): Promise<void> {
    clearTimeout(this.idleTimer);
    await this.browser?.close().catch(() => undefined);
  }
}
