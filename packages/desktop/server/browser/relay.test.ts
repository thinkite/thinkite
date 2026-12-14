// biome-ignore-all lint/suspicious/noExplicitAny: chrome.* and the messages on the wire are mocked loosely
//
// Runs the real extension (packages/browser-extension/background.js) against
// the real relay and bridge on a random local port, with `chrome.*` and the
// app around the relay mocked. No browser and no window. The steps share
// state and run in order, like the script this was moved from
// (screencast-spike test/harness.mjs).
//
// Not covered here, because it needs a real browser: screencast frames,
// focus emulation, input methods, what a page really does with the input.
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket as WsClient } from "ws";
import { createRequestGuard } from "../request-guard.ts";
import { BrowserRelay } from "./relay.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred: () => unknown, ms = 2000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await sleep(10);
  }
  return false;
}
const check = (name: string, cond: unknown, detail = "") => {
  if (!cond) expect.fail(`${name}${detail ? `  <-- ${detail}` : ""}`);
};

// ---- the app around the relay ---------------------------------------------
const app = {
  focused: true,
  log: [] as string[],
  dialogs: [] as boolean[],
  files: [] as string[],
};
let server: Server;
let relay: BrowserRelay;
let port = 0;
let base = "";
let endpoint = "";

// ---- mocked chrome ---------------------------------------------------------
const page = {
  selectAt: false,
  refuseFileChooser: false,
  beforeUnloadOnClose: false,
  /** Tabs the browser lets nobody debug. */
  noDebugger: new Set<number>(),
  /** Tabs that kept this extension's debugger from an earlier worker. */
  stillAttached: new Set<number>(),
  /** The person is dragging a tab: the tab strip cannot be changed. */
  dragging: false,
};
/** Every tab the debugger was taken off, whatever `calls` was reset to. */
const detached: number[] = [];
const calls: any[] = []; // { api, tabId, sessionId?, method?, params? }
const cdpCalls = (tabId: number) =>
  calls
    .filter((c) => c.api === "cdp" && c.tabId === tabId)
    .map((c) => c.method);
const methods = () => calls.filter((c) => c.api === "cdp").map((c) => c.method);
const listeners: Record<string, ((...args: any[]) => void)[]> = {};
const ev = (name: string) => ({
  addListener: (fn: (...args: any[]) => void) => {
    listeners[name] ??= [];
    listeners[name].push(fn);
  },
});
const emit = (name: string, ...args: any[]) => {
  for (const fn of listeners[name] ?? []) fn(...args);
};
let nextTabId = 100;
const browserTabs = new Map<number, any>();
let nextGroupId = 900;
const tabGroups = new Map<number, any>();

const chrome = {
  debugger: {
    attach: async ({ tabId }: any) => {
      if (page.noDebugger.has(tabId)) throw new Error("Cannot access a page");
      if (page.stillAttached.has(tabId))
        throw new Error(
          `Another debugger is already attached to the tab with id: ${tabId}.`,
        );
      calls.push({ api: "attach", tabId });
    },
    detach: async ({ tabId }: any) => {
      detached.push(tabId);
      calls.push({ api: "detach", tabId });
    },
    // One tab still has the debugger of a worker that is gone, and nothing
    // accounts for it.
    getTargets: async () => [
      { attached: true, tabId: 77, type: "page" },
      { attached: false, tabId: 7, type: "page" },
    ],
    sendCommand: async (
      { tabId, sessionId }: any,
      method: string,
      params: any,
    ) => {
      if (page.noDebugger.has(tabId))
        throw new Error("Debugger is not attached to the tab");
      calls.push({ api: "cdp", tabId, sessionId, method, params });
      if (method === "Target.getTargetInfo")
        return {
          targetInfo: {
            targetId: `T${tabId}`,
            type: "page",
            title: "A",
            url: "https://a.example/",
            browserContextId: "CTX",
          },
        };
      if (method === "Page.addScriptToEvaluateOnNewDocument")
        return { identifier: "S1" };
      if (method === "Page.captureScreenshot") return { data: "c3RpbGw=" };
      if (method === "Page.getLayoutMetrics")
        return {
          cssVisualViewport: { clientWidth: 1000, clientHeight: 700, scale: 1 },
        };
      if (
        method === "Page.setInterceptFileChooserDialog" &&
        params.enabled &&
        page.refuseFileChooser
      )
        throw new Error("Not allowed");
      if (method === "Runtime.evaluate") {
        // The page takes a moment: later mouse events must still wait
        // their turn.
        await sleep(30);
        return page.selectAt
          ? {
              result: { type: "object", subtype: "node", objectId: "select-1" },
            }
          : { result: { type: "object", subtype: "null", value: null } };
      }
      if (method === "Runtime.callFunctionOn" && !params.arguments)
        return {
          result: {
            value: {
              x: 10,
              y: 20,
              width: 120,
              height: 24,
              selectedIndex: 0,
              options: [
                { label: "One", disabled: false, group: "" },
                { label: "Two", disabled: false, group: "" },
              ],
            },
          },
        };
      return {};
    },
    onEvent: ev("debugger.onEvent"),
    onDetach: ev("debugger.onDetach"),
  },
  tabs: {
    create: async (props: any) => {
      const tab = {
        id: nextTabId++,
        windowId: 1,
        title: "",
        url: "",
        pendingUrl: props.url,
      };
      browserTabs.set(tab.id, tab);
      calls.push({ api: "tabs.create", tabId: tab.id, params: props });
      return tab;
    },
    update: async (tabId: number, props: any) =>
      void calls.push({ api: "tabs.update", tabId, params: props }),
    get: async (tabId: number) => {
      if (!browserTabs.has(tabId)) throw new Error(`No tab with id ${tabId}`);
      return browserTabs.get(tabId);
    },
    query: async (q: any) =>
      q?.groupId === undefined
        ? [{ id: 7, windowId: 1 }]
        : [...browserTabs.values()].filter((t) => t.groupId === q.groupId),
    ungroup: async (tabId: number) => {
      if (page.dragging) {
        calls.push({ api: "tabs.ungroup.refused", tabId });
        throw new Error(
          "Tabs cannot be edited right now (user may be dragging a tab).",
        );
      }
      browserTabs.get(tabId).groupId = -1;
      calls.push({ api: "tabs.ungroup", tabId });
    },
    group: async ({ groupId, tabIds, createProperties }: any) => {
      // No groups in a popup window, as in the real browser.
      if (tabIds.some((id: number) => browserTabs.get(id)?.windowId === 2))
        throw new Error("Tabs can only be moved to and from normal windows.");
      let id = groupId;
      if (id === undefined) {
        id = nextGroupId++;
        tabGroups.set(id, { id, windowId: createProperties.windowId });
      }
      for (const tabId of tabIds) browserTabs.get(tabId).groupId = id;
      calls.push({ api: "tabs.group", tabId: tabIds[0], params: { groupId } });
      return id;
    },
    onActivated: ev("tabs.onActivated"),
    remove: async (tabId: number) => {
      calls.push({ api: "tabs.remove", tabId });
      if (page.beforeUnloadOnClose) {
        emit("debugger.onEvent", { tabId }, "Page.javascriptDialogOpening", {
          type: "beforeunload",
          message: "",
        });
        await sleep(20);
      }
      browserTabs.delete(tabId);
      emit("tabs.onRemoved", tabId);
    },
    onUpdated: ev("tabs.onUpdated"),
    onMoved: ev("tabs.onMoved"),
    onAttached: ev("tabs.onAttached"),
    onRemoved: ev("tabs.onRemoved"),
  },
  tabGroups: {
    query: async ({ title, windowId }: any) =>
      [...tabGroups.values()].filter(
        (g) =>
          g.title === title &&
          (windowId === undefined || g.windowId === windowId),
      ),
    get: async (groupId: number) => {
      const group = tabGroups.get(groupId);
      if (!group) throw new Error(`No group with id: ${groupId}.`);
      return group;
    },
    update: async (groupId: number, props: any) =>
      void Object.assign(tabGroups.get(groupId), props),
    onUpdated: ev("tabGroups.onUpdated"),
  },
  windows: {
    create: async () => ({ tabs: [] }),
    update: async (windowId: number, props: any) =>
      void calls.push({
        api: "windows.update",
        tabId: windowId,
        params: props,
      }),
    get: async (windowId: number) =>
      windowId === 2
        ? { id: 2, type: "popup", focused: true }
        : { id: windowId, type: "normal", focused: false },
    onRemoved: ev("windows.onRemoved"),
  },
  webNavigation: {
    onCreatedNavigationTarget: ev("webNavigation.onCreatedNavigationTarget"),
  },
  alarms: {
    create: async (name: string, opts: any) =>
      void calls.push({ api: "alarms.create", method: name, params: opts }),
    onAlarm: ev("alarms.onAlarm"),
  },
  runtime: {
    onStartup: ev("runtime.onStartup"),
    onInstalled: ev("runtime.onInstalled"),
  },
};

// A browser-like WebSocket that sends an extension's Origin, as a real
// service worker would.
class ExtWebSocket extends WsClient {
  constructor(url: string) {
    super(url, {
      origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
    });
  }
}

// The extension never stops retrying; its timers are cut at the end.
let stopped = false;
const timers = new Set<ReturnType<typeof setTimeout>>();
const extTimeout = (fn: () => void, ms?: number) => {
  if (stopped) return undefined;
  const t = setTimeout(fn, ms);
  timers.add(t);
  return t;
};
const extInterval = (fn: () => void, ms?: number) => {
  if (stopped) return undefined;
  const t = setInterval(fn, ms);
  timers.add(t);
  return t;
};

// ---- the panel -------------------------------------------------------------
const ui = {
  json: [] as any[],
  frames: [] as { meta: any; body: string }[],
  sock: null as WsClient | null,
  /** What it answers when the extension asks who is watching. */
  watching: true,
};
const UI_CONFIG = {
  format: "jpeg",
  quality: 90,
  fpsCap: 60,
  maxWidth: 1000,
  maxHeight: 700,
  dpr: 2,
  retina: true,
  syncViewport: true,
  screenshotFallback: false,
  focusEmulation: true,
};
const uiSend = (obj: object) => ui.sock?.send(JSON.stringify(obj));
const announce = () =>
  uiSend(
    ui.watching ? { type: "ui_ready", config: UI_CONFIG } : { type: "ui_gone" },
  );
function connectUi(): Promise<void> {
  return new Promise((resolve) => {
    const sock = new WsClient(`ws://127.0.0.1:${port}/browser/ui`, {
      origin: base,
    });
    ui.sock = sock;
    sock.on("open", () => {
      announce();
      resolve();
    });
    sock.on("message", (data: Buffer, isBinary: boolean) => {
      if (isBinary) {
        const headerLength = data.readUInt32BE(0);
        ui.frames.push({
          meta: JSON.parse(data.subarray(4, 4 + headerLength).toString()),
          body: data.subarray(4 + headerLength).toString(),
        });
        return;
      }
      const msg = JSON.parse(data.toString());
      ui.json.push(msg);
      if (msg.type === "hello") announce();
    });
    sock.on("error", () => {});
  });
}
const lastStatus = () => ui.json.filter((m) => m.type === "status").at(-1);
const frame = (tabId: number, sessionId = 1) =>
  emit("debugger.onEvent", { tabId }, "Page.screencastFrame", {
    data: "ZnJhbWU=",
    sessionId,
    metadata: {
      deviceWidth: 1000,
      deviceHeight: 700,
      pageScaleFactor: 1,
      offsetTop: 0,
    },
  });
const mouse = (eventType: string, extra = {}) =>
  uiSend({
    type: "mouse",
    eventType,
    x: 50,
    y: 60,
    button: "left",
    buttons: 1,
    clickCount: 1,
    ...extra,
  });
const mouseCalls = () =>
  calls
    .filter((c) => c.method === "Input.dispatchMouseEvent")
    .map((c) => c.params.type);

/** How a connection attempt ends: an HTTP status when refused. */
function attempt(
  path: string,
  headers: Record<string, string>,
): Promise<number | "open"> {
  return new Promise((resolve) => {
    const s = new WsClient(`ws://127.0.0.1:${port}${path}`, { headers });
    s.on("unexpected-response", (_req, res) => {
      resolve(res.statusCode ?? 0);
      s.terminate();
    });
    s.on("open", () => {
      resolve("open");
      s.terminate();
    });
    s.on("error", () => {});
  });
}

beforeAll(async () => {
  server = createServer((_req, res) => res.end());
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
  relay = new BrowserRelay({
    serverHosts: [`127.0.0.1:${port}`],
    isAppPage: createRequestGuard([base]),
    isAppFocused: () => app.focused,
    focusApp: () => {
      app.log.push("focus");
      app.focused = true;
    },
    pickFiles: async (multiple) => {
      app.dialogs.push(multiple);
      return app.files;
    },
    log: () => {},
  });
  server.on("upgrade", (req, socket, head) => {
    if (!relay.upgrade(req, socket, head)) socket.destroy();
  });
  endpoint = relay.cdpEndpoint(`ws://127.0.0.1:${port}`);
});

afterAll(async () => {
  stopped = true;
  for (const t of timers) clearTimeout(t);
  relay.close();
  ui.sock?.terminate();
  await new Promise((r) => server.close(r));
});

describe("the browser relay, with the real extension", () => {
  it("lets in only who each path is for", async () => {
    const ext = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
    expect(
      await attempt("/browser/ext", { origin: "https://evil.example" }),
    ).toBe(403);
    expect(await attempt("/browser/ext", {})).toBe(403);
    // A domain rebound to this address names itself in Host.
    expect(
      await attempt("/browser/ext", { origin: ext, host: "evil.example" }),
    ).toBe(403);
    expect(
      await attempt("/browser/ui", { origin: "https://evil.example" }),
    ).toBe(403);
    expect(await attempt("/browser/ui", { origin: ext })).toBe(403);
    expect(await attempt("/browser/cdp?token=nope", {})).toBe(403);
    expect(
      await attempt(endpoint.slice(`ws://127.0.0.1:${port}`.length), {
        origin: "https://evil.example",
      }),
    ).toBe(403);
    expect(await attempt("/browser/ui", { origin: base })).toBe("open");
    await sleep(50);
  });

  it("the extension connects by itself", async () => {
    await connectUi();
    check(
      "a panel with no browser is told so",
      await waitFor(() => lastStatus()?.disconnected === true),
    );
    const source = readFileSync(
      fileURLToPath(
        new URL("../../../browser-extension/background.js", import.meta.url),
      ),
      "utf8",
    );
    check(
      "the extension names the app's port",
      source.includes("ws://127.0.0.1:5199/browser/ext"),
    );
    new Function(
      "chrome",
      "WebSocket",
      "setTimeout",
      "setInterval",
      source.replace(
        "ws://127.0.0.1:5199/browser/ext",
        `ws://127.0.0.1:${port}/browser/ext`,
      ),
    )(chrome, ExtWebSocket, extTimeout, extInterval);

    check(
      "says hello",
      await waitFor(() => ui.json.some((m) => m.type === "hello")),
    );
    check(
      "reconnect alarm registered at 30s",
      calls.some(
        (c) => c.api === "alarms.create" && c.params.periodInMinutes === 0.5,
      ),
    );
    check(
      "first status: no tabs",
      await waitFor(
        () =>
          lastStatus()?.disconnected !== true &&
          lastStatus()?.tabs?.length === 0 &&
          lastStatus().activeTabId === null,
      ),
    );
    await sleep(50);
  });

  it("opens, streams and switches tabs", async () => {
    uiSend({ type: "tab", action: "create", url: "example.com" });
    check(
      "status reports the new active tab",
      await waitFor(() => lastStatus()?.activeTabId === 100),
    );
    await waitFor(() => cdpCalls(100).includes("Page.startScreencast"));
    const created = calls.find((c) => c.api === "tabs.create");
    check(
      "tab created in the background with normalized url",
      created?.params.url === "https://example.com" &&
        created.params.active === false,
      JSON.stringify(created?.params),
    );
    check(
      "debugger attached with no click",
      calls.some((c) => c.api === "attach" && c.tabId === 100),
    );
    const group = tabGroups.get(browserTabs.get(100).groupId);
    check(
      "the app's tab is put in a new, folded group named after the app",
      group?.title === "🪁 Thinkite" &&
        group.color === "blue" &&
        group.collapsed === true &&
        group.windowId === 1,
      JSON.stringify(group),
    );
    const order = cdpCalls(100).join(" > ");
    check(
      "CDP order: enable, viewport, focus, stop, start",
      order ===
        "Page.enable > Emulation.setDeviceMetricsOverride > Emulation.setFocusEmulationEnabled > Page.stopScreencast > Page.setInterceptFileChooserDialog > Page.startScreencast",
      order,
    );
    const vp = calls.find(
      (c) =>
        c.method === "Emulation.setDeviceMetricsOverride" && c.tabId === 100,
    ).params;
    check(
      "viewport uses the panel's size",
      vp.width === 1000 && vp.height === 700 && vp.deviceScaleFactor === 2,
      JSON.stringify(vp),
    );
    const sc = calls.find(
      (c) => c.method === "Page.startScreencast" && c.tabId === 100,
    ).params;
    check(
      "screencast asks for physical pixels (2x) at Q90",
      sc.maxWidth === 2000 && sc.maxHeight === 1400 && sc.quality === 90,
      JSON.stringify(sc),
    );

    frame(100);
    check(
      "frame forwarded with its tabId",
      await waitFor(() =>
        ui.frames.some(
          (f) =>
            f.meta.tabId === 100 &&
            f.meta.source === "screencast" &&
            f.body === "frame",
        ),
      ),
    );
    check(
      "frame acked",
      calls.some(
        (c) => c.method === "Page.screencastFrameAck" && c.tabId === 100,
      ),
    );

    // A second tab: the first one stops streaming.
    calls.length = 0;
    uiSend({ type: "tab", action: "create", url: "" });
    check(
      "second tab becomes active",
      await waitFor(
        () =>
          lastStatus()?.activeTabId === 101 && lastStatus().tabs.length === 2,
      ),
    );
    await waitFor(() => cdpCalls(101).includes("Page.startScreencast"));
    check(
      "the second tab joins the same group",
      tabGroups.size === 1 &&
        browserTabs.get(101).groupId === browserTabs.get(100).groupId,
      `${tabGroups.size} groups`,
    );
    const old = cdpCalls(100).join(" > ");
    check(
      "previous tab: screencast stopped, focus emulation off, still attached",
      old ===
        "Page.stopScreencast > Emulation.setFocusEmulationEnabled > Page.setInterceptFileChooserDialog" &&
        !calls.some((c) => c.api === "detach"),
      old,
    );
    const before = ui.frames.length;
    calls.length = 0;
    frame(100, 7);
    await sleep(80);
    check(
      "late frame from the old tab is acked but not forwarded",
      ui.frames.length === before &&
        calls.some(
          (c) => c.method === "Page.screencastFrameAck" && c.tabId === 100,
        ),
    );
    check(
      "initial still sent when no screencast frame came",
      await waitFor(
        () =>
          ui.frames.some(
            (f) => f.meta.tabId === 101 && f.meta.source === "initial",
          ),
        1000,
      ),
    );

    calls.length = 0;
    ui.frames.length = 0;
    uiSend({ type: "tab", action: "activate", tabId: 100 });
    check(
      "switch back to the first tab",
      await waitFor(() => lastStatus()?.activeTabId === 100),
    );
    await waitFor(() => cdpCalls(100).includes("Page.startScreencast"));
    check("no re-attach on switch", !calls.some((c) => c.api === "attach"));
    frame(100);
    check(
      "frames flow from the switched-to tab",
      await waitFor(() =>
        ui.frames.some(
          (f) => f.meta.tabId === 100 && f.meta.source === "screencast",
        ),
      ),
    );
  });

  it("sends input to the tab on screen, and a resize to every tab", async () => {
    calls.length = 0;
    uiSend({
      type: "mouse",
      eventType: "mousePressed",
      x: 5,
      y: 6,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    uiSend({ type: "insertText", text: "你好" });
    await waitFor(() => calls.some((c) => c.method === "Input.insertText"));
    check(
      "input dispatched to the active tab only",
      cdpCalls(100).join(",") ===
        "Runtime.evaluate,Input.dispatchMouseEvent,Input.insertText" &&
        cdpCalls(101).length === 0,
      cdpCalls(100).join(","),
    );
    calls.length = 0;
    uiSend({ type: "config", ...UI_CONFIG, maxWidth: 1200 });
    await waitFor(() => cdpCalls(100).includes("Page.startScreencast"));
    check(
      "resize re-applies viewport on all tabs",
      cdpCalls(100).includes("Emulation.setDeviceMetricsOverride") &&
        cdpCalls(101).includes("Emulation.setDeviceMetricsOverride"),
    );
    check(
      "resize restarts the screencast only on the active tab",
      !cdpCalls(101).includes("Page.startScreencast"),
    );
  });

  it("stops encoding while nobody looks at the panel", async () => {
    await waitFor(() => cdpCalls(100).includes("Page.startScreencast"));
    calls.length = 0;
    ui.watching = false;
    announce();
    check(
      "panel hidden: screencast stopped, focus emulation off",
      await waitFor(
        () =>
          cdpCalls(100).includes("Page.stopScreencast") &&
          cdpCalls(100).includes("Emulation.setFocusEmulationEnabled"),
      ),
      cdpCalls(100).join(),
    );
    await sleep(40);
    check(
      "panel hidden: tabs stay attached at the panel's size",
      !calls.some((c) => c.api === "detach") &&
        !methods().includes("Emulation.clearDeviceMetricsOverride"),
      methods().join(),
    );
    const before = ui.frames.length;
    frame(100, 3);
    await sleep(60);
    check(
      "panel hidden: a late frame is not forwarded",
      ui.frames.length === before,
    );

    // A tab opened meanwhile (the agent's, say) is attached and listed, not streamed.
    calls.length = 0;
    uiSend({ type: "tab", action: "create", url: "hidden.example" });
    check(
      "tab opened while hidden is listed",
      await waitFor(
        () =>
          lastStatus()?.activeTabId === 102 && lastStatus().tabs.length === 3,
      ),
    );
    await sleep(60);
    check(
      "tab opened while hidden is attached but not streamed",
      calls.some((c) => c.api === "attach" && c.tabId === 102) &&
        !methods().includes("Page.startScreencast"),
      methods().join(),
    );
    await sleep(300);
    check("no still either", ui.frames.length === before);

    // The window closes: a later one gets the tab list at once.
    ui.sock?.close();
    await sleep(60);
    ui.json.length = 0;
    await connectUi();
    check(
      "a panel that connects later gets the tab list as it stands",
      await waitFor(
        () =>
          lastStatus()?.activeTabId === 102 && lastStatus().tabs.length === 3,
      ),
      JSON.stringify(lastStatus()),
    );
    await sleep(60);
    check(
      "and still nothing is encoded",
      !methods().includes("Page.startScreencast"),
    );

    calls.length = 0;
    ui.watching = true;
    announce();
    check(
      "panel shown: the tab on screen streams again",
      await waitFor(() => cdpCalls(102).includes("Page.startScreencast")),
      cdpCalls(102).join(),
    );
    uiSend({ type: "tab", action: "close", tabId: 102 });
    check(
      "closing it falls back to another tab",
      await waitFor(
        () =>
          lastStatus()?.tabs.length === 2 && lastStatus().activeTabId !== 102,
      ),
    );
    uiSend({ type: "tab", action: "activate", tabId: 100 });
    await waitFor(() => lastStatus()?.activeTabId === 100);
  });

  it("closes a tab in the browser when the app closes it", async () => {
    uiSend({ type: "tab", action: "activate", tabId: 101 });
    await waitFor(() => cdpCalls(101).includes("Page.startScreencast"));
    calls.length = 0;
    uiSend({ type: "tab", action: "close", tabId: 101 });
    check(
      "closing a tab removes the browser tab",
      await waitFor(() =>
        calls.some((c) => c.api === "tabs.remove" && c.tabId === 101),
      ),
    );
    check(
      "remaining tab takes over",
      await waitFor(
        () =>
          lastStatus()?.activeTabId === 100 && lastStatus().tabs.length === 1,
      ),
    );
  });

  // The person moves a tab in the browser's own tab strip: `groupId` is what
  // the browser then reports for it.
  const moveTab = (tabId: number, groupId: number) => {
    browserTabs.get(tabId).groupId = groupId;
    emit("tabs.onUpdated", tabId, { groupId }, browserTabs.get(tabId));
  };
  const appGroup = () => browserTabs.get(100).groupId as number;
  const listed = (tabId: number) =>
    lastStatus()?.tabs.some((t: any) => t.tabId === tabId) === true;

  it("drops a debugger an earlier worker left behind", () => {
    check(
      "the stray tab is let go, the unattached one is left alone",
      detached.includes(77) && !detached.includes(7),
      detached.join(),
    );
  });

  it("takes a tab the person drags into the app's group", async () => {
    browserTabs.set(60, {
      id: 60,
      windowId: 1,
      title: "Mine",
      url: "https://mine.example/",
    });
    calls.length = 0;
    moveTab(60, appGroup());
    check(
      "the tab is attached and becomes the one on screen",
      (await waitFor(() => lastStatus()?.activeTabId === 60)) &&
        calls.some((c) => c.api === "attach" && c.tabId === 60),
    );
    check(
      "it gets the panel's size",
      await waitFor(() =>
        cdpCalls(60).includes("Emulation.setDeviceMetricsOverride"),
      ),
    );
  });

  it("gives back a tab the person drags out of the group", async () => {
    await waitFor(() => cdpCalls(60).includes("Page.startScreencast"));
    calls.length = 0;
    moveTab(60, -1);
    check(
      "the tab leaves the panel, which falls back to another",
      await waitFor(() => !listed(60) && lastStatus()?.activeTabId === 100),
    );
    check(
      "it is detached with its own size back, and not closed",
      calls.some((c) => c.api === "detach" && c.tabId === 60) &&
        cdpCalls(60).includes("Emulation.clearDeviceMetricsOverride") &&
        !calls.some((c) => c.api === "tabs.remove"),
      cdpCalls(60).join(),
    );
  });

  it("ignores a drag that only passes through the group", async () => {
    calls.length = 0;
    moveTab(60, appGroup());
    await sleep(100);
    moveTab(60, -1);
    await sleep(900);
    check(
      "nothing was attached",
      !calls.some((c) => c.api === "attach") && !listed(60),
    );
  });

  it("moves a web page it cannot take back out, once the drag is over", async () => {
    browserTabs.set(62, {
      id: 62,
      windowId: 1,
      title: "Store",
      url: "https://store.example/",
    });
    page.noDebugger.add(62);
    page.dragging = true;
    calls.length = 0;
    ui.json.length = 0;
    moveTab(62, appGroup());
    check(
      "while the drag lasts the browser refuses, and it tries again",
      await waitFor(
        () => calls.filter((c) => c.api === "tabs.ungroup.refused").length >= 2,
        4000,
      ),
    );
    page.dragging = false;
    check(
      "the tab is moved out of the group",
      await waitFor(() =>
        calls.some((c) => c.api === "tabs.ungroup" && c.tabId === 62),
      ),
    );
    check(
      "the panel hears nothing of it",
      !listed(62) && !ui.json.some((m) => m.type === "error"),
    );
    page.noDebugger.delete(62);
  });

  it("leaves a new-tab page in the group and takes it when it goes to a web page", async () => {
    browserTabs.set(63, {
      id: 63,
      windowId: 1,
      title: "New tab",
      url: "edge://newtab/",
    });
    page.noDebugger.add(63);
    calls.length = 0;
    moveTab(63, appGroup());
    await sleep(900);
    check(
      "the browser's own page stays in the group, not held",
      !calls.some((c) => c.api.startsWith("tabs.ungroup")) && !listed(63),
    );
    page.noDebugger.delete(63);
    Object.assign(browserTabs.get(63), {
      url: "https://later.example/",
      title: "Later",
    });
    emit(
      "tabs.onUpdated",
      63,
      { url: "https://later.example/" },
      browserTabs.get(63),
    );
    check(
      "once it shows a web page it is taken",
      await waitFor(() => lastStatus()?.activeTabId === 63),
    );
  });

  it("takes back, as it is, a tab that kept the debugger from an earlier worker", async () => {
    browserTabs.set(64, {
      id: 64,
      windowId: 1,
      title: "Kept",
      url: "https://kept.example/",
    });
    page.stillAttached.add(64);
    calls.length = 0;
    moveTab(64, appGroup());
    check(
      "the tab is listed without a second attach",
      (await waitFor(() => listed(64))) &&
        !calls.some((c) => c.api === "attach" && c.tabId === 64),
    );
    check(
      "what the earlier worker left running on it is stopped",
      cdpCalls(64).includes("Page.stopScreencast"),
      cdpCalls(64).join(),
    );
    page.stillAttached.delete(64);
  });

  it("puts a tab out of the group when the person cancels the debugging", async () => {
    calls.length = 0;
    emit("debugger.onDetach", { tabId: 64 }, "canceled_by_user");
    check(
      "the tab leaves the panel and the group",
      await waitFor(
        () =>
          !listed(64) &&
          calls.some((c) => c.api === "tabs.ungroup" && c.tabId === 64),
      ),
    );
  });

  it("lets go of every tab when the group is renamed", async () => {
    const group = tabGroups.get(appGroup());
    calls.length = 0;
    group.title = "Mine now";
    emit("tabGroups.onUpdated", group);
    check(
      "the tabs are given back, not closed",
      (await waitFor(() => lastStatus()?.tabs.length === 0)) &&
        !calls.some((c) => c.api === "tabs.remove"),
    );
    group.title = "🪁 Thinkite";
    emit("tabGroups.onUpdated", group);
    check(
      "named back, its tabs are taken again",
      await waitFor(() => listed(100) && listed(63)),
    );
    uiSend({ type: "tab", action: "close", tabId: 63 });
    await waitFor(() => !listed(63));
    uiSend({ type: "tab", action: "activate", tabId: 100 });
    await waitFor(() => lastStatus()?.activeTabId === 100);
  });

  it("lists the tabs in the browser's order", async () => {
    const order = () =>
      lastStatus()
        ?.tabs.map((t: any) => t.tabId)
        .join();
    // `index` is a tab's place in the browser's tab strip.
    browserTabs.get(100).index = 5;
    for (const [id, index] of [
      [66, 2],
      [67, 9],
    ]) {
      browserTabs.set(id, {
        id,
        windowId: 1,
        index,
        title: `Tab ${id}`,
        url: `https://tab${id}.example/`,
      });
      moveTab(id, appGroup());
      await waitFor(() => lastStatus()?.activeTabId === id);
    }
    check(
      "a tab dropped ahead of another is listed ahead of it",
      order() === "66,100,67",
      order(),
    );
    browserTabs.get(67).index = 0;
    emit("tabs.onMoved", 67, { windowId: 1, fromIndex: 9, toIndex: 0 });
    check(
      "a tab moved in the tab strip moves in the list",
      await waitFor(() => order() === "67,66,100"),
      order(),
    );
    uiSend({ type: "tab", action: "activate", tabId: 66 });
    await waitFor(() => lastStatus()?.activeTabId === 66);
    uiSend({ type: "tab", action: "close", tabId: 66 });
    check(
      "the tab after a closed one takes over the screen",
      await waitFor(() => !listed(66) && lastStatus()?.activeTabId === 100),
      JSON.stringify(lastStatus()),
    );
    uiSend({ type: "tab", action: "close", tabId: 67 });
    await waitFor(() => !listed(67));
  });

  it("takes a tab that joined the group while the app was away", async () => {
    // No event for it: the tab is simply there when the app comes back.
    browserTabs.set(65, {
      id: 65,
      windowId: 1,
      title: "Meanwhile",
      url: "https://meanwhile.example/",
      groupId: appGroup(),
    });
    const killer = new WsClient(`ws://127.0.0.1:${port}/browser/ext`, {
      origin: "chrome-extension://other",
    });
    await new Promise((r) => killer.on("open", r));
    ui.json.length = 0;
    killer.close();
    check(
      "when the app is back the tab is taken, and the one on screen stays",
      (await waitFor(() => listed(65) && listed(100), 5000)) &&
        lastStatus().activeTabId === 100,
      JSON.stringify(lastStatus()),
    );
    uiSend({ type: "tab", action: "close", tabId: 65 });
    await waitFor(() => !listed(65));
  });

  it("survives the app going away and coming back", async () => {
    await waitFor(() => cdpCalls(100).includes("Page.startScreencast"));
    calls.length = 0;
    ui.json.length = 0;
    // Another extension connection takes the relay's one seat: the real
    // one is dropped, as if the app had quit.
    const killer = new WsClient(`ws://127.0.0.1:${port}/browser/ext`, {
      origin: "chrome-extension://other",
    });
    await new Promise((r) => killer.on("open", r));
    check(
      "on disconnect: screencast stopped and viewport override cleared",
      await waitFor(
        () =>
          cdpCalls(100).includes("Page.stopScreencast") &&
          cdpCalls(100).includes("Emulation.clearDeviceMetricsOverride"),
      ),
      cdpCalls(100).join(","),
    );
    check(
      "on disconnect: debugger stays attached",
      !calls.some((c) => c.api === "detach"),
    );
    calls.length = 0;
    killer.close();
    check(
      "the panel is told the browser is gone",
      await waitFor(() =>
        ui.json.some((m) => m.type === "status" && m.disconnected === true),
      ),
    );
    check(
      "extension reconnects by itself and says hello",
      await waitFor(() => ui.json.some((m) => m.type === "hello"), 5000),
    );
    check(
      "after reconnect: viewport re-applied and screencast restarted",
      await waitFor(
        () =>
          cdpCalls(100).includes("Emulation.setDeviceMetricsOverride") &&
          cdpCalls(100).includes("Page.startScreencast"),
      ),
      cdpCalls(100).join(","),
    );
    check(
      "after reconnect: status still lists the tab",
      await waitFor(() => lastStatus()?.activeTabId === 100),
    );
  });

  it("adopts a tab one of its pages opens, and comes back to the front", async () => {
    await waitFor(() => cdpCalls(100).includes("Page.startScreencast"));
    calls.length = 0;
    // Not ours: a tab opened from the user's own tab 7 is left alone.
    browserTabs.set(300, {
      id: 300,
      windowId: 1,
      active: true,
      title: "User's",
      url: "https://user.example/",
    });
    emit("webNavigation.onCreatedNavigationTarget", {
      sourceTabId: 7,
      tabId: 300,
    });
    await sleep(100);
    check(
      "a tab opened by the user's own page is not adopted",
      !calls.some((c) => c.api === "attach"),
    );

    // Ours: tab 100 (in the background; the user looks at tab 7) opens
    // tab 200, which the browser makes its window's active tab.
    app.log.length = 0;
    app.focused = true;
    browserTabs.set(200, {
      id: 200,
      windowId: 1,
      active: true,
      title: "Popup",
      url: "https://popup.example/",
    });
    emit("tabs.onActivated", { tabId: 200, windowId: 1 });
    emit("webNavigation.onCreatedNavigationTarget", {
      sourceTabId: 100,
      tabId: 200,
    });
    check(
      "opened tab is adopted and shown",
      await waitFor(
        () =>
          lastStatus()?.activeTabId === 200 && lastStatus().tabs.length === 2,
      ),
    );
    check(
      "user's own tab is made active again",
      calls.some(
        (c) =>
          c.api === "tabs.update" && c.tabId === 7 && c.params.active === true,
      ),
    );
    check(
      "relay keeps the popup notice to itself",
      !ui.json.some((m) => m.type === "popup"),
    );
    check(
      "app does not grab focus before it lost it",
      app.log.length === 0,
      app.log.join(),
    );
    app.focused = false;
    relay.noteAppBlur();
    check(
      "app comes back to the front after the popup",
      app.log.join() === "focus",
      app.log.join(),
    );

    // The person is not in the app (it lost focus long ago): a tab that
    // opens in the browser stays in front.
    app.log.length = 0;
    app.focused = false;
    const realNow = Date.now;
    Date.now = () => realNow() + 10_000;
    try {
      browserTabs.set(202, {
        id: 202,
        windowId: 1,
        active: true,
        title: "Docs",
        url: "https://docs.example/",
      });
      emit("tabs.onActivated", { tabId: 202, windowId: 1 });
      emit("webNavigation.onCreatedNavigationTarget", {
        sourceTabId: 200,
        tabId: 202,
      });
      check(
        "tab opened while the person is elsewhere is adopted",
        await waitFor(() => lastStatus()?.activeTabId === 202),
      );
      check(
        "app stays in the background when the person was not there",
        app.log.length === 0,
      );
    } finally {
      Date.now = realNow;
    }
    uiSend({ type: "tab", action: "close", tabId: 202 });
    await waitFor(() => lastStatus()?.activeTabId === 200);
    uiSend({ type: "tab", action: "close", tabId: 200 });
    check(
      "closing the opened tabs returns to the opener",
      await waitFor(
        () =>
          lastStatus()?.activeTabId === 100 && lastStatus().tabs.length === 1,
      ),
    );
  });

  it("hands the panel the page UI a stream cannot show", async () => {
    await waitFor(() => cdpCalls(100).includes("Page.startScreencast"));
    check(
      "status says file choosers can be intercepted",
      await waitFor(() => lastStatus()?.fileChooser === "ok"),
      lastStatus()?.fileChooser,
    );

    // An ordinary press: checked for a <select> first, and the release
    // still follows the press.
    calls.length = 0;
    mouse("mousePressed");
    mouse("mouseReleased", { buttons: 0 });
    check(
      "press and release both reach the page",
      await waitFor(() => mouseCalls().length === 2),
    );
    check(
      "order kept: select check, press, release",
      methods().join(" > ") ===
        "Runtime.evaluate > Input.dispatchMouseEvent > Input.dispatchMouseEvent" &&
        mouseCalls().join() === "mousePressed,mouseReleased",
      methods().join(" > "),
    );
    check(
      "no option list offered for an ordinary press",
      !ui.json.some((m) => m.type === "select"),
    );

    // A press on a <select>: the panel gets the options, the choice goes
    // back to the page.
    calls.length = 0;
    page.selectAt = true;
    mouse("mousePressed");
    mouse("mouseReleased", { buttons: 0 });
    check(
      "panel is offered the option list",
      await waitFor(() => ui.json.some((m) => m.type === "select")),
    );
    const offer = ui.json.find((m) => m.type === "select");
    check(
      "offer names the tab, the place and the options",
      offer.tabId === 100 &&
        offer.x === 10 &&
        offer.height === 24 &&
        offer.options.length === 2 &&
        offer.selectedIndex === 0,
      JSON.stringify(offer),
    );
    await waitFor(() => mouseCalls().length === 2);
    page.selectAt = false;
    calls.length = 0;
    uiSend({ type: "select", id: offer.id, index: 1 });
    check(
      "choice is applied in the page",
      await waitFor(() =>
        calls.some(
          (c) =>
            c.method === "Runtime.callFunctionOn" &&
            c.params.objectId === "select-1" &&
            c.params.arguments?.[0].value === 1 &&
            c.params.userGesture === true,
        ),
      ),
    );
    check(
      "select handle released and the list closed",
      await waitFor(
        () =>
          methods().includes("Runtime.releaseObject") &&
          ui.json.some((m) => m.type === "selectClosed" && m.id === offer.id),
      ),
    );

    // alert / confirm / prompt: shown in the panel, input held back, the
    // answer sent to the page.
    calls.length = 0;
    emit("debugger.onEvent", { tabId: 100 }, "Page.javascriptDialogOpening", {
      type: "prompt",
      message: "Your name?",
      defaultPrompt: "anon",
    });
    check(
      "status carries the open dialog",
      await waitFor(() => lastStatus()?.dialog?.type === "prompt"),
      JSON.stringify(lastStatus()?.dialog),
    );
    mouse("mousePressed");
    uiSend({
      type: "key",
      eventType: "keyDown",
      key: "a",
      code: "KeyA",
      keyCode: 65,
    });
    uiSend({ type: "insertText", text: "x" });
    await sleep(80);
    check(
      "no input reaches a page blocked by a dialog",
      methods().length === 0,
      methods().join(" > "),
    );
    uiSend({ type: "dialog", accept: true, promptText: "Ada" });
    check(
      "answer sent to the page",
      await waitFor(() =>
        calls.some(
          (c) =>
            c.method === "Page.handleJavaScriptDialog" &&
            c.params.accept === true &&
            c.params.promptText === "Ada",
        ),
      ),
    );
    emit("debugger.onEvent", { tabId: 100 }, "Page.javascriptDialogClosed", {
      result: true,
      userInput: "Ada",
    });
    check(
      "dialog cleared from status once closed",
      await waitFor(() => lastStatus()?.dialog === null),
    );

    // <input type=file>: the app's own file dialog, then the paths go to
    // the page's input.
    calls.length = 0;
    ui.json.length = 0;
    app.files = ["/tmp/a.txt", "/tmp/b.txt"];
    emit("debugger.onEvent", { tabId: 100 }, "Page.fileChooserOpened", {
      mode: "selectMultiple",
      backendNodeId: 55,
    });
    check(
      "the app opens a file dialog that allows several files",
      await waitFor(() => app.dialogs.at(-1) === true),
    );
    check(
      "picked files are set on the page's input",
      await waitFor(() =>
        calls.some(
          (c) =>
            c.method === "DOM.setFileInputFiles" &&
            c.params.backendNodeId === 55 &&
            c.params.files.join() === "/tmp/a.txt,/tmp/b.txt",
        ),
      ),
    );
    check(
      "relay keeps the file chooser message to itself",
      !ui.json.some((m) => m.type === "fileChooser"),
    );
    calls.length = 0;
    app.files = [];
    emit("debugger.onEvent", { tabId: 100 }, "Page.fileChooserOpened", {
      mode: "selectSingle",
      backendNodeId: 56,
    });
    await waitFor(() => app.dialogs.length === 2);
    await sleep(60);
    check(
      "single-file dialog; cancelling sets nothing",
      app.dialogs.at(-1) === false &&
        !methods().includes("DOM.setFileInputFiles"),
    );
  });

  it("lets a CDP client drive the tabs, within limits", async () => {
    const agent = {
      msgs: [] as any[],
      waiters: new Map<number, (msg: any) => void>(),
      seq: 0,
      sock: new WsClient(endpoint),
    };
    await new Promise((r) => agent.sock.on("open", r));
    agent.sock.on("message", (data: Buffer) => {
      const msg = JSON.parse(data.toString());
      agent.msgs.push(msg);
      if (msg.id !== undefined) agent.waiters.get(msg.id)?.(msg);
    });
    const rpc = (method: string, params?: object, sessionId?: string) =>
      new Promise<any>((resolve) => {
        const id = ++agent.seq;
        agent.waiters.set(id, resolve);
        agent.sock.send(JSON.stringify({ id, method, params, sessionId }));
      });
    const eventsOf = (method: string) =>
      agent.msgs.filter((m) => m.method === method);
    const indexOf = (pred: (m: any) => boolean) => agent.msgs.findIndex(pred);

    const version = await rpc("Browser.getVersion");
    check(
      "root: Browser.getVersion is answered locally",
      version.result?.product?.startsWith("Chrome/") &&
        version.sessionId === undefined,
      JSON.stringify(version),
    );
    check(
      "nothing is announced before the client asks",
      eventsOf("Target.attachedToTarget").length === 0,
    );

    const auto = await rpc("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    });
    const announced = eventsOf("Target.attachedToTarget")[0];
    check(
      "root auto-attach announces the attached tab as a page, before the answer",
      announced?.params.sessionId === "tab-100" &&
        announced.params.targetInfo.targetId === "T100" &&
        announced.params.targetInfo.browserContextId === "CTX" &&
        announced.sessionId === undefined &&
        indexOf((m) => m === announced) < indexOf((m) => m.id === auto.id),
      JSON.stringify(announced),
    );
    check(
      "root auto-attach is not sent to the tab",
      !calls.some((c) => c.method === "Target.setAutoAttach"),
    );

    calls.length = 0;
    const enabled = await rpc("Runtime.enable", {}, "tab-100");
    check(
      "page session command goes to the tab's debugger",
      enabled.sessionId === "tab-100" &&
        enabled.result &&
        calls.some(
          (c) =>
            c.method === "Runtime.enable" &&
            c.tabId === 100 &&
            c.sessionId === undefined,
        ),
      JSON.stringify(enabled),
    );
    await rpc(
      "Target.setAutoAttach",
      { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
      "tab-100",
    );
    await rpc(
      "Page.addScriptToEvaluateOnNewDocument",
      { source: "1" },
      "tab-100",
    );

    emit("debugger.onEvent", { tabId: 100 }, "Runtime.consoleAPICalled", {
      type: "log",
    });
    check(
      "tab events reach the client on the page session",
      await waitFor(
        () => eventsOf("Runtime.consoleAPICalled")[0]?.sessionId === "tab-100",
      ),
    );
    const framesBefore = ui.frames.length;
    frame(100, 9);
    await waitFor(() => ui.frames.length > framesBefore);
    await sleep(40);
    check(
      "screencast frames go to the panel only",
      ui.frames.length > framesBefore &&
        eventsOf("Page.screencastFrame").length === 0,
    );

    // An iframe in another process: Chrome's own session id, both ways.
    emit("debugger.onEvent", { tabId: 100 }, "Target.attachedToTarget", {
      sessionId: "CHILD1",
      targetInfo: { targetId: "IF1", type: "iframe" },
      waitingForDebugger: true,
    });
    await waitFor(() => eventsOf("Target.attachedToTarget").length === 2);
    calls.length = 0;
    const child = await rpc("Runtime.runIfWaitingForDebugger", {}, "CHILD1");
    check(
      "child session command carries Chrome's session id",
      child.sessionId === "CHILD1" &&
        calls.some(
          (c) =>
            c.method === "Runtime.runIfWaitingForDebugger" &&
            c.tabId === 100 &&
            c.sessionId === "CHILD1",
        ),
      JSON.stringify(calls),
    );
    const urlBefore = lastStatus()?.url;
    emit(
      "debugger.onEvent",
      { tabId: 100, sessionId: "CHILD1" },
      "Page.frameNavigated",
      { frame: { id: "F9", url: "https://frame.example/" } },
    );
    check(
      "child session events reach the client",
      await waitFor(() =>
        eventsOf("Page.frameNavigated").some((m) => m.sessionId === "CHILD1"),
      ),
    );
    await sleep(40);
    check(
      "child session events do not touch the app's own tab state",
      lastStatus()?.url === urlBefore &&
        !calls.some((c) => c.method === "Emulation.setDeviceMetricsOverride"),
    );

    // A dialog goes to the person, not to the client.
    emit("debugger.onEvent", { tabId: 100 }, "Page.javascriptDialogOpening", {
      type: "alert",
      message: "hi",
    });
    check(
      "dialog: card in the panel",
      await waitFor(() => lastStatus()?.dialog?.message === "hi"),
    );
    await sleep(40);
    calls.length = 0;
    const answer = await rpc(
      "Page.handleJavaScriptDialog",
      { accept: false },
      "tab-100",
    );
    check(
      "dialog: by default the client is neither told nor allowed to answer",
      eventsOf("Page.javascriptDialogOpening").length === 0 &&
        /refused/.test(answer.error?.message) &&
        calls.length === 0,
      JSON.stringify(answer),
    );
    emit("debugger.onEvent", { tabId: 100 }, "Page.javascriptDialogClosed", {});
    await waitFor(() => lastStatus()?.dialog === null);

    calls.length = 0;
    const refused = await rpc("Network.clearBrowserCookies", {}, "tab-100");
    const passkeys = await rpc("WebAuthn.enable", {}, "tab-100");
    check(
      "destructive methods are refused and never sent",
      /refused/.test(refused.error?.message) &&
        /refused/.test(passkeys.error?.message) &&
        calls.length === 0,
      JSON.stringify(refused),
    );
    const media = await rpc(
      "Emulation.setEmulatedMedia",
      { features: [{ name: "prefers-color-scheme", value: "light" }] },
      "tab-100",
    );
    check(
      "the client's appearance defaults are answered but never reach the person's tab",
      media.result && !media.error && calls.length === 0,
      JSON.stringify(media),
    );

    // Focus emulation is the extension's: on for the tab on screen, and for
    // a tab the client is acting in, for as long as the action runs.
    const focusCalls = () =>
      calls
        .filter(
          (c) =>
            c.tabId === 100 &&
            c.method === "Emulation.setFocusEmulationEnabled",
        )
        .map((c) => c.params.enabled);
    const ownFocus = await rpc(
      "Emulation.setFocusEmulationEnabled",
      { enabled: true },
      "tab-100",
    );
    check(
      "the client's own focus emulation is answered but never sent",
      ownFocus.result && !ownFocus.error && calls.length === 0,
      JSON.stringify(ownFocus),
    );
    const wasWatching = ui.watching;
    check(
      "tab 100 is the tab on screen",
      lastStatus()?.activeTabId === 100,
      JSON.stringify(lastStatus()),
    );
    ui.watching = false;
    announce();
    await sleep(80);

    calls.length = 0;
    await rpc("Runtime.evaluate", { expression: "1" }, "tab-100");
    check(
      "a command outside an action leaves a tab nobody looks at as it is",
      focusCalls().length === 0,
      cdpCalls(100).join(),
    );
    relay.bridge.setActing(true);
    await rpc("Runtime.evaluate", { expression: "1" }, "tab-100");
    await rpc("Runtime.evaluate", { expression: "2" }, "tab-100");
    check(
      "an action turns focus emulation on in its tab, once, ahead of its first command",
      cdpCalls(100).join(" > ") ===
        "Runtime.evaluate > Emulation.setFocusEmulationEnabled > Runtime.evaluate > Runtime.evaluate" &&
        focusCalls().join() === "true",
      cdpCalls(100).join(" > "),
    );
    relay.bridge.setActing(false);
    check(
      "the end of the action turns it off again",
      await waitFor(() => focusCalls().join() === "true,false"),
      focusCalls().join(),
    );

    calls.length = 0;
    ui.watching = true;
    announce();
    await waitFor(() => cdpCalls(100).includes("Page.startScreencast"));
    relay.bridge.setActing(true);
    await rpc("Runtime.evaluate", { expression: "1" }, "tab-100");
    relay.bridge.setActing(false);
    await sleep(80);
    check(
      "the tab on screen keeps focus emulation when an action in it ends",
      !focusCalls().includes(false),
      focusCalls().join(),
    );
    relay.bridge.setActing(true);
    await rpc("Runtime.evaluate", { expression: "1" }, "tab-100");
    calls.length = 0;
    ui.watching = false;
    announce();
    await waitFor(() => cdpCalls(100).includes("Page.stopScreencast"));
    await sleep(60);
    check(
      "a tab that leaves the screen during an action keeps it until the action ends",
      focusCalls().length === 0,
      cdpCalls(100).join(),
    );
    relay.bridge.setActing(false);
    check(
      "and loses it then",
      await waitFor(() => focusCalls().join() === "false"),
      focusCalls().join(),
    );
    ui.watching = wasWatching;
    announce();
    await sleep(80);
    calls.length = 0;

    check(
      "unknown session is an error",
      /not found/.test((await rpc("Page.enable", {}, "NOPE")).error?.message),
    );
    check(
      "unsupported root method is an error",
      /not available/.test(
        (await rpc("Browser.getWindowForTarget", {})).error?.message,
      ),
    );

    // The client opens a tab, then closes it.
    agent.msgs.length = 0;
    const made = await rpc("Target.createTarget", { url: "about:blank" });
    const newTab = lastStatus().activeTabId;
    const madeEvent = eventsOf("Target.attachedToTarget")[0];
    check(
      "createTarget opens an app tab and announces it before the answer",
      newTab !== 100 &&
        made.result?.targetId === `T${newTab}` &&
        madeEvent?.params.sessionId === `tab-${newTab}` &&
        indexOf((m) => m === madeEvent) < indexOf((m) => m.id === made.id) &&
        lastStatus().tabs.length === 2,
      JSON.stringify(made),
    );
    check(
      "the announcement happened once",
      eventsOf("Target.attachedToTarget").length === 1,
    );
    const shut = await rpc("Target.closeTarget", {
      targetId: made.result.targetId,
    });
    check(
      "closeTarget closes the tab and tells the client",
      shut.result?.success === true &&
        (await waitFor(() =>
          eventsOf("Target.detachedFromTarget").some(
            (m) => m.params.sessionId === `tab-${newTab}`,
          ),
        )) &&
        calls.some((c) => c.api === "tabs.remove" && c.tabId === newTab),
    );
    await waitFor(
      () => lastStatus()?.activeTabId === 100 && lastStatus().tabs.length === 1,
    );

    // The client leaves: what it turned on is taken back, Page stays
    // enabled, and events stop.
    calls.length = 0;
    agent.sock.close();
    await waitFor(() => calls.some((c) => c.method === "Target.setAutoAttach"));
    await sleep(60);
    const undone = cdpCalls(100);
    check(
      "leaving undoes the client's setup",
      undone.includes("Runtime.disable") &&
        undone.includes("Page.removeScriptToEvaluateOnNewDocument") &&
        !undone.includes("Page.disable") &&
        calls.find((c) => c.method === "Target.setAutoAttach")?.params
          .autoAttach === false,
      undone.join(),
    );

    // A client that asked for the dialogs gets them.
    {
      const sock = new WsClient(`${endpoint}&dialogs=agent`);
      const got: any[] = [];
      await new Promise((r) => sock.on("open", r));
      sock.on("message", (data: Buffer) =>
        got.push(JSON.parse(data.toString())),
      );
      sock.send(
        JSON.stringify({
          id: 1,
          method: "Target.setAutoAttach",
          params: { autoAttach: true, flatten: true },
        }),
      );
      await waitFor(() => got.some((m) => m.id === 1));
      emit("debugger.onEvent", { tabId: 100 }, "Page.javascriptDialogOpening", {
        type: "confirm",
        message: "sure?",
      });
      await waitFor(() =>
        got.some((m) => m.method === "Page.javascriptDialogOpening"),
      );
      calls.length = 0;
      sock.send(
        JSON.stringify({
          id: 2,
          method: "Page.handleJavaScriptDialog",
          params: { accept: true },
          sessionId: "tab-100",
        }),
      );
      await waitFor(() => got.some((m) => m.id === 2));
      check(
        "dialogs=agent: the client is told and may answer",
        got.some(
          (m) =>
            m.method === "Page.javascriptDialogOpening" &&
            m.sessionId === "tab-100",
        ) &&
          calls.some(
            (c) =>
              c.method === "Page.handleJavaScriptDialog" &&
              c.params.accept === true,
          ),
      );
      emit(
        "debugger.onEvent",
        { tabId: 100 },
        "Page.javascriptDialogClosed",
        {},
      );
      sock.close();
      await waitFor(() => lastStatus()?.dialog === null);
      await sleep(80);
    }

    const uiJsonBefore = ui.json.length;
    emit("debugger.onEvent", { tabId: 100 }, "Runtime.consoleAPICalled", {
      type: "log",
    });
    await sleep(60);
    check(
      "no CDP traffic leaks to the panel, with or without a client",
      !ui.json.some(
        (m) =>
          m.type === "cdpEvent" ||
          m.type === "cdpResult" ||
          m.type === "tabCreated",
      ) && ui.json.length === uiJsonBefore,
    );
  });

  it("takes back an agent's setup itself when the app goes away with the agent attached", async () => {
    // A client of the bridge that sets a tab up the way Playwright does.
    const setUp = async () => {
      const sock = new WsClient(endpoint);
      const answered = new Set<number>();
      await new Promise((r) => sock.on("open", r));
      sock.on("message", (data: Buffer) => {
        const msg = JSON.parse(data.toString());
        if (msg.id !== undefined) answered.add(msg.id);
      });
      let seq = 0;
      const send = async (
        method: string,
        params: object,
        sessionId?: string,
      ) => {
        const id = ++seq;
        sock.send(JSON.stringify({ id, method, params, sessionId }));
        await waitFor(() => answered.has(id));
      };
      await send("Target.setAutoAttach", { autoAttach: true, flatten: true });
      await send("Page.enable", {}, "tab-100");
      await send("Runtime.enable", {}, "tab-100");
      await send("Network.enable", {}, "tab-100");
      await send("Network.disable", {}, "tab-100");
      await send(
        "Target.setAutoAttach",
        { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
        "tab-100",
      );
      await send(
        "Page.addScriptToEvaluateOnNewDocument",
        { source: "1" },
        "tab-100",
      );
      return sock;
    };
    // The app goes away (another connection takes the extension's seat) and
    // comes back; `during` is what the extension sent to tab 100 meanwhile.
    const appRestarts = async () => {
      calls.length = 0;
      ui.json.length = 0;
      const killer = new WsClient(`ws://127.0.0.1:${port}/browser/ext`, {
        origin: "chrome-extension://other",
      });
      await new Promise((r) => killer.on("open", r));
      await waitFor(() =>
        cdpCalls(100).includes("Emulation.clearDeviceMetricsOverride"),
      );
      await sleep(60);
      const during = calls.filter((c) => c.api === "cdp" && c.tabId === 100);
      killer.close();
      await waitFor(() => ui.json.some((m) => m.type === "hello"), 5000);
      await waitFor(() => cdpCalls(100).includes("Page.startScreencast"));
      return during;
    };
    const TAKEN_BACK = [
      "Runtime.disable",
      "Network.disable",
      "Page.removeScriptToEvaluateOnNewDocument",
      "Target.setAutoAttach",
      "Page.disable",
    ];

    // The client left first: the app took everything back, nothing is left
    // for the extension to do.
    const polite = await setUp();
    calls.length = 0;
    polite.close();
    await waitFor(() => calls.some((c) => c.method === "Target.setAutoAttach"));
    await sleep(60);
    const afterLeave = (await appRestarts())
      .map((c) => c.method)
      .filter((m) => TAKEN_BACK.includes(m));
    check(
      "app gone after the client left: nothing is taken back twice",
      afterLeave.length === 0,
      afterLeave.join(),
    );

    // The app goes with the client still attached. Without this the next
    // client's Runtime.enable would announce no execution contexts.
    const abandoned = await setUp();
    const during = await appRestarts();
    const taken = during
      .map((c) => c.method)
      .filter((m) => TAKEN_BACK.includes(m));
    check(
      "app gone with a client attached: the extension takes its setup back, auto-attach last, Page left on",
      taken.join(" > ") ===
        "Page.removeScriptToEvaluateOnNewDocument > Runtime.disable > Target.setAutoAttach",
      taken.join(" > "),
    );
    check(
      "the script is removed by its id, and auto-attach is turned off",
      during.find((c) => c.method.startsWith("Page.removeScript"))?.params
        .identifier === "S1" &&
        during.find((c) => c.method === "Target.setAutoAttach")?.params
          .autoAttach === false,
    );
    abandoned.close();
    await sleep(80);
    check(
      "after reconnect: status still lists the tab",
      await waitFor(() => lastStatus()?.activeTabId === 100),
    );
  });

  it("drops a tab the user closes in the browser", async () => {
    emit("tabs.onRemoved", 100);
    check(
      "tab closed in the browser disappears from the panel",
      await waitFor(
        () =>
          lastStatus()?.tabs.length === 0 && lastStatus().activeTabId === null,
      ),
    );
  });
});
