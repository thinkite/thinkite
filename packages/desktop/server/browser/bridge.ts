// Lets a stock CDP client (Playwright's `connectOverCDP`) drive the tabs the
// browser extension holds, by standing in for a browser's DevTools endpoint.
//
// The client believes it talks to a browser: a root session, plus one flat
// session per page. Here the root session is answered locally (there is no
// browser-level target behind `chrome.debugger`), each attached tab is
// announced as a page target with the made-up session id `tab-<tabId>`, and
// everything sent on a page session goes to `chrome.debugger.sendCommand`
// through the extension. Sessions of iframes and workers keep Chrome's own
// ids.
//
// Shape taken from Playwright's own extension relay as of v1.65
// (cdpRelay.ts, Apache-2.0); the refused methods are from browse's
// guardrails.rs (MIT). Moved here from the screencast-spike repository
// (electron/cdp-bridge.js), where each rule below was measured.

import { randomBytes, timingSafeEqual } from "node:crypto";
import type { WebSocket } from "ws";

type Params = Record<string, unknown>;

const BROWSER_TARGET = {
  targetId: "bridge-browser",
  type: "browser",
  title: "",
  url: "",
  attached: true,
  canAccessOpener: false,
};

// Things an agent must never do to the person's own browser profile,
// whatever the client library asks for.
const REFUSED = new Map([
  ["Network.clearBrowserCookies", "it would log the person out of every site"],
  ["Network.clearBrowserCache", "it would clear the person's browser cache"],
  ["Storage.clearCookies", "it would log the person out of every site"],
  ["Network.deleteCookies", "it would delete the person's cookies"],
  ["Storage.clearDataForOrigin", "it would erase a site's stored data"],
  ["Storage.clearDataForStorageKey", "it would erase a site's stored data"],
  ["Browser.close", "it would close the person's browser"],
  [
    "Browser.grantPermissions",
    "it would grant a site permissions the person never approved",
  ],
  ["Browser.setPermission", "it would change a site permission"],
  ["Browser.resetPermissions", "it would reset the person's site permissions"],
  ["Page.bringToFront", "it would raise the browser over the person's work"],
  [
    "Target.activateTarget",
    "it would raise the browser over the person's work",
  ],
]);

// Answered "done" without reaching the tab. Playwright sends these to every
// page it attaches to, as its defaults: measured with playwright-core
// 1.66.0, it forces prefers-color-scheme: light (plus reduced-motion,
// forced-colors and contrast) on each page, which would turn a dark-mode
// person's own tabs light for as long as the agent is attached.
//
// Focus emulation is the extension's to set, not the client's. Playwright
// turns it on for every page it attaches to, which would leave each tab the
// app holds counting as visible and focused until the extension next turned
// it off (a tab switch), whether or not the agent ever acts in it. The
// extension keeps it on for the tab on screen and for a tab the agent is
// acting in (`setActing` below).
const SWALLOWED = new Set([
  "Emulation.setEmulatedMedia",
  "Emulation.setFocusEmulationEnabled",
]);

// JS dialogs (alert / confirm / prompt / beforeunload) belong to the person
// by default: the panel shows a card and the person answers. Measured with
// playwright-core 1.66.0: a client with no dialog listener answers every
// dialog "cancel" at once, including one the person's own click opened, so
// by default the client is not told about dialogs and may not answer them.
// `dialogs=agent` in the endpoint address gives them to the client instead.
const DIALOG_EVENTS = new Set([
  "Page.javascriptDialogOpening",
  "Page.javascriptDialogClosed",
]);

const pageSessionId = (tabId: number) => `tab-${tabId}`;

interface BridgeTab {
  tabId: number;
  targetId: string | null;
  /** The one announcement of this tab to the client, while it runs or after. */
  announced: Promise<void> | null;
  /** The client has been told about the tab. */
  live: boolean;
  /** What to send when the client goes away, oldest first. */
  undo: [method: string, params: Params][];
  autoAttach: boolean;
}

interface Client {
  socket: WebSocket;
  autoAttach: boolean;
  dialogs: "agent" | "person";
}

interface Waiter {
  resolve: (result: Params) => void;
  reject: (error: Error) => void;
  tabId: number;
}

/** What the bridge reads of the extension's messages. */
export interface ExtensionMessage {
  type?: unknown;
  [key: string]: unknown;
}

export class CdpBridge {
  /** A CDP client must present this (the relay checks it). */
  readonly token = randomBytes(24).toString("hex");
  private userAgent = "";
  private readonly tabs = new Map<number, BridgeTab>();
  /** Chrome's session id of an iframe or worker -> its tab. */
  private readonly children = new Map<string, number>();
  /** Commands sent to the extension that have no answer yet. */
  private readonly pending = new Map<number, Waiter>();
  /** Tabs the client asked for that the extension has not reported yet. */
  private readonly creates = new Map<number, (tabId: number | null) => void>();
  private seq = 0;
  private client: Client | null = null;
  /** An action of the tools is running (`setActing`). */
  private acting = false;
  /** Tabs the extension was told the client is acting in. */
  private readonly focused = new Set<number>();

  constructor(
    private readonly opts: {
      /** False when the extension is not connected. */
      sendToExtension: (message: object) => boolean;
      log?: (line: string) => void;
    },
  ) {}

  private log(line: string): void {
    (this.opts.log ?? console.log)(line);
  }

  get hasClient(): boolean {
    return this.client !== null;
  }

  checkToken(candidate: string | null): boolean {
    const a = Buffer.from(candidate ?? "");
    const b = Buffer.from(this.token);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  // ---- Extension side ----------------------------------------------------

  /** True when the message was for the bridge only (not for the panel). */
  onExtensionMessage(msg: ExtensionMessage): boolean {
    if (msg.type === "hello") {
      if (typeof msg.userAgent === "string") this.userAgent = msg.userAgent;
      // A reconnected extension has forgotten that an agent is attached,
      // and which tabs it is acting in.
      this.focused.clear();
      if (this.client)
        this.opts.sendToExtension({ type: "agent", attached: true });
      return false;
    }
    if (msg.type === "status") {
      if (Array.isArray(msg.tabs)) this.syncTabs(msg.tabs);
      return false;
    }
    if (msg.type === "cdpResult") {
      const waiter = this.pending.get(msg.id as number);
      if (waiter) {
        this.pending.delete(msg.id as number);
        if (msg.error !== undefined)
          waiter.reject(new Error(String(msg.error)));
        else waiter.resolve((msg.result as Params | undefined) ?? {});
      }
      return true;
    }
    if (msg.type === "cdpEvent") {
      this.onEvent(msg);
      return true;
    }
    if (msg.type === "tabCreated") {
      const done = this.creates.get(msg.requestId as number);
      if (done) {
        this.creates.delete(msg.requestId as number);
        done(typeof msg.tabId === "number" ? msg.tabId : null);
      }
      return true;
    }
    return false;
  }

  onExtensionGone(): void {
    for (const tab of Array.from(this.tabs.values())) this.dropTab(tab);
    for (const waiter of this.pending.values())
      waiter.reject(new Error("The extension disconnected"));
    this.pending.clear();
    for (const done of this.creates.values()) done(null);
    this.creates.clear();
  }

  private syncTabs(list: unknown[]): void {
    const seen = new Set<number>();
    for (const entry of list) {
      const tabId = (entry as { tabId?: unknown } | null)?.tabId;
      if (typeof tabId !== "number") continue;
      seen.add(tabId);
      this.tab(tabId);
    }
    for (const tab of Array.from(this.tabs.values())) {
      if (!seen.has(tab.tabId)) this.dropTab(tab);
    }
    if (this.client?.autoAttach) {
      for (const tab of this.tabs.values()) void this.announce(tab);
    }
  }

  private tab(tabId: number): BridgeTab {
    let tab = this.tabs.get(tabId);
    if (!tab) {
      tab = {
        tabId,
        targetId: null,
        announced: null,
        live: false,
        undo: [],
        autoAttach: false,
      };
      this.tabs.set(tabId, tab);
    }
    return tab;
  }

  private dropTab(tab: BridgeTab): void {
    this.tabs.delete(tab.tabId);
    this.focused.delete(tab.tabId);
    for (const [sessionId, tabId] of this.children) {
      if (tabId === tab.tabId) this.children.delete(sessionId);
    }
    for (const [id, waiter] of this.pending) {
      if (waiter.tabId !== tab.tabId) continue;
      this.pending.delete(id);
      waiter.reject(new Error("Target closed"));
    }
    if (tab.live) {
      tab.live = false;
      this.emit(undefined, "Target.detachedFromTarget", {
        sessionId: pageSessionId(tab.tabId),
        targetId: tab.targetId,
      });
    }
  }

  /** One CDP command to a tab (or to a child session of it), through the
   *  extension. */
  private ext(
    tabId: number,
    method: string,
    params: Params = {},
    sessionId?: string,
  ): Promise<Params> {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.pending.set(id, { resolve, reject, tabId });
      const sent = this.opts.sendToExtension({
        type: "cdp",
        id,
        tabId,
        sessionId,
        method,
        params,
      });
      if (!sent) {
        this.pending.delete(id);
        reject(new Error("The extension is not connected"));
      }
    });
  }

  private onEvent(msg: ExtensionMessage): void {
    const tab = this.tabs.get(msg.tabId as number);
    if (!tab) return;
    const method = String(msg.method);
    const params = msg.params as Params | undefined;
    const child = params?.sessionId;
    if (method === "Target.attachedToTarget" && typeof child === "string")
      this.children.set(child, tab.tabId);
    if (method === "Target.detachedFromTarget" && typeof child === "string")
      this.children.delete(child);
    if (!tab.live) return;
    if (DIALOG_EVENTS.has(method) && this.client?.dialogs !== "agent") return;
    const sessionId =
      typeof msg.sessionId === "string" && msg.sessionId !== ""
        ? msg.sessionId
        : pageSessionId(tab.tabId);
    this.emit(sessionId, method, params);
  }

  // ---- Client side -------------------------------------------------------

  /**
   * The tools start (`true`) or end an action in a page: a click, a fill, a
   * key. A page whose tab is not on screen counts as hidden and gets no
   * animation frames, and Playwright waits for two of them before it
   * presses (measured: `locator.click` in such a tab runs into its 10 s
   * limit at "waiting for element to be visible, enabled and stable"). So
   * for as long as an action runs, each tab the client sends a command to is
   * reported to the extension, which keeps that tab's focus emulation on;
   * at the end they are all given back. The client cannot name the tab
   * itself: Playwright does not tell its user which browser tab a page is.
   */
  setActing(on: boolean): void {
    this.acting = on;
    if (on) return;
    for (const tabId of this.focused)
      this.opts.sendToExtension({ type: "agentFocus", tabId, on: false });
    this.focused.clear();
  }

  /** One client at a time: a newer one replaces the one before. */
  acceptClient(
    socket: WebSocket,
    { dialogs = "person" }: { dialogs?: "agent" | "person" } = {},
  ): void {
    if (this.client) {
      const previous = this.client;
      void this.releaseClient(previous);
      previous.socket.close(1000, "Replaced by a newer client");
    }
    const client: Client = { socket, autoAttach: false, dialogs };
    this.client = client;
    this.opts.sendToExtension({ type: "agent", attached: true });
    this.log(`[browser] CDP client connected (dialogs: ${dialogs})`);

    socket.on("message", (data) => {
      let msg: {
        id?: number;
        method?: unknown;
        params?: Params;
        sessionId?: string;
      };
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      void this.onClientMessage(client, msg);
    });
    socket.on("close", () => void this.releaseClient(client));
  }

  private async onClientMessage(
    client: Client,
    {
      id,
      method,
      params,
      sessionId,
    }: { id?: number; method?: unknown; params?: Params; sessionId?: string },
  ): Promise<void> {
    if (typeof method !== "string") return;
    const send = (body: object) => {
      if (client.socket.readyState === client.socket.OPEN)
        client.socket.send(JSON.stringify({ id, sessionId, ...body }));
    };
    try {
      send({
        result: await this.dispatch(client, method, params ?? {}, sessionId),
      });
    } catch (err) {
      send({
        error: {
          code: -32000,
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
  }

  private async dispatch(
    client: Client,
    method: string,
    params: Params,
    sessionId: string | undefined,
  ): Promise<Params> {
    const refused =
      REFUSED.get(method) ??
      (method.startsWith("WebAuthn.")
        ? "it would stand in for the person's passkeys"
        : "");
    if (refused) throw new Error(`${method} is refused: ${refused}`);
    if (method === "Page.handleJavaScriptDialog" && client.dialogs !== "agent")
      throw new Error(
        "Page.handleJavaScriptDialog is refused: dialogs are answered by the person in the app",
      );
    if (!sessionId) return this.root(client, method, params);

    const isPage = sessionId.startsWith("tab-");
    const tabId = isPage
      ? Number(sessionId.slice(4))
      : this.children.get(sessionId);
    const tab = tabId === undefined ? undefined : this.tabs.get(tabId);
    if (!tab) throw new Error("Session with given id not found.");
    if (SWALLOWED.has(method)) return {};
    if (this.acting && !this.focused.has(tab.tabId)) {
      // Sent ahead of the command, so the tab is visible to its page by
      // the time the command runs.
      this.focused.add(tab.tabId);
      this.opts.sendToExtension({
        type: "agentFocus",
        tabId: tab.tabId,
        on: true,
      });
    }
    const result = await this.ext(
      tab.tabId,
      method,
      params,
      isPage ? undefined : sessionId,
    );
    if (isPage) this.remember(tab, method, params, result);
    return result;
  }

  /** What has to be taken back when the client goes away, so the tab is
   *  left as the client found it. */
  private remember(
    tab: BridgeTab,
    method: string,
    params: Params,
    result: Params,
  ): void {
    if (
      method === "Page.addScriptToEvaluateOnNewDocument" &&
      result.identifier
    ) {
      tab.undo.push([
        "Page.removeScriptToEvaluateOnNewDocument",
        { identifier: result.identifier },
      ]);
    } else if (method === "Runtime.addBinding" && params.name) {
      tab.undo.push(["Runtime.removeBinding", { name: params.name }]);
    } else if (method === "Target.setAutoAttach") {
      tab.autoAttach = params.autoAttach !== false;
    } else if (method.endsWith(".enable") && method !== "Page.enable") {
      // Page stays enabled: the extension's own screencast and dialog
      // handling need it.
      const disable = `${method.slice(0, -".enable".length)}.disable`;
      if (!tab.undo.some(([name]) => name === disable))
        tab.undo.push([disable, {}]);
    }
  }

  private async root(
    client: Client,
    method: string,
    params: Params,
  ): Promise<Params> {
    switch (method) {
      case "Browser.getVersion": {
        const version =
          /Chrome\/([\d.]+)/.exec(this.userAgent)?.[1] ?? "0.0.0.0";
        return {
          protocolVersion: "1.3",
          product: `Chrome/${version}`,
          revision: "",
          userAgent: this.userAgent,
          jsVersion: "",
        };
      }
      // Downloads stay the browser's own; the rest has nothing to do here.
      case "Browser.setDownloadBehavior":
      case "Target.setDiscoverTargets":
      case "Target.detachFromTarget":
        return {};
      case "Target.setAutoAttach":
        client.autoAttach = params.autoAttach !== false;
        if (client.autoAttach)
          await Promise.all(
            Array.from(this.tabs.values(), (tab) => this.announce(tab)),
          );
        return {};
      case "Target.getTargetInfo": {
        if (!params.targetId || params.targetId === BROWSER_TARGET.targetId)
          return { targetInfo: BROWSER_TARGET };
        const tab = this.tabByTarget(params.targetId);
        if (!tab) throw new Error("No target with given id found");
        return this.ext(tab.tabId, "Target.getTargetInfo");
      }
      case "Target.getTargets": {
        const infos = await Promise.all(
          Array.from(this.tabs.values(), (tab) =>
            this.ext(tab.tabId, "Target.getTargetInfo").catch(() => null),
          ),
        );
        return {
          targetInfos: infos.flatMap((info) =>
            info === null ? [] : [info.targetInfo],
          ),
        };
      }
      case "Target.createTarget": {
        const requestId = ++this.seq;
        const tabId = await new Promise<number | null>((resolve) => {
          this.creates.set(requestId, resolve);
          const sent = this.opts.sendToExtension({
            type: "tab",
            action: "create",
            url: params.url || "about:blank",
            requestId,
          });
          if (!sent) {
            this.creates.delete(requestId);
            resolve(null);
          }
        });
        if (tabId === null) throw new Error("The browser could not open a tab");
        // The page must be announced before this answer: the client looks
        // it up by target id right away.
        const tab = this.tab(tabId);
        await this.announce(tab);
        if (!tab.targetId) throw new Error("The new tab went away");
        return { targetId: tab.targetId };
      }
      case "Target.closeTarget": {
        const tab = this.tabByTarget(params.targetId);
        if (!tab) throw new Error("No target with given id found");
        this.opts.sendToExtension({
          type: "tab",
          action: "close",
          tabId: tab.tabId,
        });
        return { success: true };
      }
      default:
        throw new Error(`${method} is not available through the extension`);
    }
  }

  private tabByTarget(targetId: unknown): BridgeTab | undefined {
    for (const tab of this.tabs.values()) {
      if (tab.targetId === targetId) return tab;
    }
    return undefined;
  }

  /** Tells the client about a tab, once. */
  private announce(tab: BridgeTab): Promise<void> {
    if (!tab.announced) {
      tab.announced = (async () => {
        const { targetInfo } = (await this.ext(
          tab.tabId,
          "Target.getTargetInfo",
        )) as { targetInfo: { targetId: string; browserContextId?: string } };
        if (!this.client || !this.tabs.has(tab.tabId)) return;
        tab.targetId = targetInfo.targetId;
        this.emit(undefined, "Target.attachedToTarget", {
          sessionId: pageSessionId(tab.tabId),
          // The client drops a page that names no browser context.
          targetInfo: {
            ...targetInfo,
            attached: true,
            browserContextId: targetInfo.browserContextId || "bridge-context",
          },
          waitingForDebugger: false,
        });
        tab.live = true;
      })().catch((err) => {
        tab.announced = null;
        this.log(
          `[browser] could not announce tab ${tab.tabId}: ${err instanceof Error ? err.message : err}`,
        );
      });
    }
    return tab.announced;
  }

  private emit(
    sessionId: string | undefined,
    method: string,
    params: Params | undefined,
  ): void {
    const socket = this.client?.socket;
    if (socket && socket.readyState === socket.OPEN)
      socket.send(JSON.stringify({ method, params, sessionId }));
  }

  /** The client is gone: take back what it turned on in each tab. */
  private async releaseClient(client: Client): Promise<void> {
    if (this.client !== client) return;
    this.client = null;
    this.setActing(false);
    this.opts.sendToExtension({ type: "agent", attached: false });
    this.log("[browser] CDP client disconnected");
    // Reset every tab before the first await, so a client that connects
    // meanwhile starts clean.
    const work: [tabId: number, undo: BridgeTab["undo"]][] = [];
    for (const tab of this.tabs.values()) {
      const undo = tab.undo.splice(0).reverse();
      // Children the client asked to be held at start would stay frozen
      // without this.
      if (tab.autoAttach)
        undo.push([
          "Target.setAutoAttach",
          { autoAttach: false, waitForDebuggerOnStart: false, flatten: true },
        ]);
      tab.autoAttach = false;
      tab.announced = null;
      tab.live = false;
      work.push([tab.tabId, undo]);
    }
    this.children.clear();
    for (const [tabId, undo] of work) {
      for (const [method, params] of undo)
        await this.ext(tabId, method, params).catch(() => {});
    }
  }
}
