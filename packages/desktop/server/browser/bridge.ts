// Lets a CDP client, Thinkite's server, drive the tabs the browser extension
// holds, by standing in for a browser's DevTools endpoint.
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
  // It may come from the person's own click. The panel shows a card for it.
  [
    "Page.handleJavaScriptDialog",
    "dialogs are for the person to answer, so ask them to",
  ],
]);

const pageSessionId = (tabId: number) => `tab-${tabId}`;

interface BridgeTab {
  tabId: number;
  targetId: string | null;
  /** The one announcement of this tab to the client, while it runs or after. */
  announced: Promise<void> | null;
  /** The client has been told about the tab. */
  live: boolean;
}

interface Client {
  socket: WebSocket;
  autoAttach: boolean;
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

  constructor(
    private readonly opts: {
      /** `host:port` of the app's own pages: never opened in a tab. */
      ownHosts: readonly string[];
      /** False when the extension is not connected. */
      sendToExtension: (message: object) => boolean;
      log?: (line: string) => void;
    },
  ) {}

  private log(line: string): void {
    (this.opts.log ?? console.log)(line);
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
      // A reconnected extension has forgotten that an agent is attached.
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
    // It connects again for the next thing it wants, and hears why it can't.
    this.dropClient();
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
      };
      this.tabs.set(tabId, tab);
    }
    return tab;
  }

  private dropTab(tab: BridgeTab): void {
    this.tabs.delete(tab.tabId);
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
    const sessionId =
      typeof msg.sessionId === "string" && msg.sessionId !== ""
        ? msg.sessionId
        : pageSessionId(tab.tabId);
    this.emit(sessionId, method, params);
  }

  // ---- Client side -------------------------------------------------------

  dropClient(): void {
    const { client } = this;
    if (!client) return;
    this.releaseClient(client);
    client.socket.close(1000);
  }

  /** One client at a time: a newer one replaces the one before. */
  acceptClient(socket: WebSocket): void {
    this.dropClient();
    const client: Client = { socket, autoAttach: false };
    this.client = client;
    this.opts.sendToExtension({ type: "agent", attached: true });
    this.log("[browser] CDP client connected");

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
    socket.on("close", () => this.releaseClient(client));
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
    if (!sessionId) return this.root(client, method, params);

    const isPage = sessionId.startsWith("tab-");
    const tabId = isPage
      ? Number(sessionId.slice(4))
      : this.children.get(sessionId);
    const tab = tabId === undefined ? undefined : this.tabs.get(tabId);
    if (!tab) throw new Error("Session with given id not found.");
    if (method === "Page.navigate") this.checkAddress(params.url);
    if (method === "Emulation.setFocusEmulationEnabled") {
      // The client keeps it on while it acts in the tab: a page that is not
      // on screen gets no animation frames, and a click waits for them. The
      // extension also has it on for the tab that is, so it is the one who
      // turns it off.
      this.opts.sendToExtension({
        type: "agentFocus",
        tabId: tab.tabId,
        on: params.enabled === true,
      });
      return {};
    }
    return this.ext(tab.tabId, method, params, isPage ? undefined : sessionId);
  }

  private checkAddress(address: unknown): void {
    if (address === undefined || address === "about:blank") return;
    const url = URL.parse(String(address));
    if (url === null || !/^https?:$/.test(url.protocol))
      throw new Error("Only http and https addresses can be opened");
    if (this.opts.ownHosts.includes(url.host))
      throw new Error(
        `${url.host} is Thinkite itself, not a page to open in the browser`,
      );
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
        this.checkAddress(params.url);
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

  /** The client is gone. The extension takes back what it turned on. */
  private releaseClient(client: Client): void {
    if (this.client !== client) return;
    this.client = null;
    this.opts.sendToExtension({ type: "agent", attached: false });
    this.log("[browser] CDP client disconnected");
    for (const tab of this.tabs.values()) {
      tab.announced = null;
      tab.live = false;
    }
    this.children.clear();
  }
}
