// The Thinkite desktop app's own server (packages/desktop/server/browser/relay.ts).
const WS_URL = "ws://127.0.0.1:5199/browser/ext";
const PROTOCOL_VERSION = "1.3";

const FALLBACK_GRACE_MS = 1500;
const FALLBACK_INTERVAL_MS = 100;
const INITIAL_STILL_MS = 200;
const RECONNECT_BASE_MS = 500;
const RECONNECT_CAP_MS = 3000;
// setTimeout retries die with a suspended service worker; this alarm wakes it to try again.
const RECONNECT_ALARM = "thinkite-browser-reconnect";
// A <select> with more options than this keeps its native popup.
const SELECT_OPTION_LIMIT = 2000;
// A busy page must not hold a mouse press back for long.
const SELECT_GUARD_TIMEOUT_MS = 300;

// The browser draws a <select>'s option list outside the page, where the screencast never sees it (and for a
// background tab it is not shown at all). These three run in the page so the app can draw the list itself.

// Just before a left press at (x, y). On a dropdown <select> the press that follows keeps its page handlers but
// loses its default, so no native popup opens. Returns the select, or null for a press that goes through as is.
const GUARD_SELECT_SCRIPT = `(x, y, limit) => {
  let el = document.elementFromPoint(x, y);
  while (el && el.shadowRoot) {
    const inner = el.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === el) break;
    el = inner;
  }
  if (el && el.tagName === "OPTION") el = el.closest("select");
  if (!el || el.tagName !== "SELECT" || el.multiple || el.size > 1) return null;
  if (el.matches(":disabled") || el.options.length > limit) return null;
  const armedAt = performance.now();
  addEventListener(
    "mousedown",
    (event) => {
      // Only the press this was armed for: a later one gets the native behaviour back.
      if (performance.now() - armedAt > 1000 || !event.composedPath().includes(el)) return;
      event.preventDefault();
      el.focus({ preventScroll: true });
    },
    { capture: true, once: true },
  );
  return el;
}`;
// On the guarded select, after the press: where it is (viewport CSS px) and what it offers.
const DESCRIBE_SELECT_SCRIPT = `function () {
  if (!this.isConnected) return null;
  const { left, top, width, height } = this.getBoundingClientRect();
  const group = (option) => (option.parentElement.tagName === "OPTGROUP" ? option.parentElement : null);
  return {
    x: left,
    y: top,
    width,
    height,
    selectedIndex: this.selectedIndex,
    options: Array.from(this.options, (option) => ({
      label: (option.label || option.text).slice(0, 200),
      disabled: option.disabled || Boolean(group(option)?.disabled),
      group: group(option)?.label || "",
    })),
  };
}`;
const CHOOSE_SELECT_SCRIPT = `function (index) {
  const option = this.options[index];
  if (!this.isConnected || !option || option.disabled || this.selectedIndex === index) return;
  this.selectedIndex = index;
  this.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
}`;

// Changes every time the service worker starts. A restart loses `sessions`, and from the outside it looks like an
// ordinary reconnect, so the app is told which run of the worker it is talking to.
const BOOT_ID = Date.now();

let ws = null;
let keepaliveTimer = null;
let reconnectTimer = null;
let reconnectAttempt = 0;

// Every tab the debugger is attached to: tabId -> session. Only `activeTabId` runs a screencast;
// the others stay attached but idle (Page.stopScreencast) so CPU stays flat.
// The map's order is the order the panel shows the tabs in: the browser's own (syncOrder).
// session = { tabId, windowId, title, url, grouped, lastFrameAt, lastReapplyAt, dialog, select, fileChooser }
//   grouped: the tab has been seen in the app's tab group (leaving the group then gives it back to the person)
//   dialog: an open alert / confirm / prompt / beforeunload, which blocks the page until the app answers it
//   select: the <select> whose options the app is showing, { id, objectId }
//   fileChooser: a file input waiting for the app's file dialog, { backendNodeId }
const sessions = new Map();
let activeTabId = null;
// App tabs being closed: a "leave this page?" dialog must not keep them open.
const closingTabs = new Set();
let selectSeq = 0;
// Whether Chrome lets this extension intercept file dialogs: "unknown" | "ok" | the error it gave.
let fileChooserSupport = "unknown";
// A CDP client behind the app (the agent's Playwright) is driving the attached tabs. While
// it is, every CDP event of an attached tab is also sent to the app, child sessions (iframes, workers) included.
let agentAttached = false;
// What the agent's client turned on in each tab and has not turned off again: tabId -> Map of key -> [method,
// params] that takes it back. The app takes these back itself when the client leaves; this copy is for when the app
// goes away with a client still attached (it quit, crashed or restarted). Left on, they break the next client:
//   - Runtime.enable on a tab where it is already on announces no execution contexts, so every evaluate of the next
//     client waits forever;
//   - Target.setAutoAttach holds new iframes / workers until a client that is gone lets them run;
//   - init scripts and bindings of the old client would pile up on the page.
const agentUndo = new Map();
const AUTO_ATTACH_OFF = [
  "Target.setAutoAttach",
  { autoAttach: false, waitForDebuggerOnStart: false, flatten: true },
];

// Keeps agentUndo in step with a command of the agent's client to a tab (not to a child session: those go with
// auto-attach). `result` is given once the browser has answered.
function noteAgentCommand(tabId, method, params, result) {
  const undo = agentUndo.get(tabId);
  const set = (key, entry) => {
    if (undo) undo.set(key, entry);
    else agentUndo.set(tabId, new Map([[key, entry]]));
  };
  if (method === "Target.setAutoAttach") {
    if (params?.autoAttach) set(method, AUTO_ATTACH_OFF);
    else undo?.delete(method);
  } else if (method === "Page.addScriptToEvaluateOnNewDocument") {
    if (result?.identifier) {
      set(`script:${result.identifier}`, [
        "Page.removeScriptToEvaluateOnNewDocument",
        { identifier: result.identifier },
      ]);
    }
  } else if (method === "Page.removeScriptToEvaluateOnNewDocument") {
    undo?.delete(`script:${params?.identifier}`);
  } else if (method === "Runtime.addBinding") {
    if (params?.name) {
      set(`binding:${params.name}`, [
        "Runtime.removeBinding",
        { name: params.name },
      ]);
    }
  } else if (method === "Runtime.removeBinding") {
    undo?.delete(`binding:${params?.name}`);
  } else if (method.endsWith(".enable")) {
    // Page stays enabled: the extension's own screencast and dialog handling need it.
    if (method !== "Page.enable") {
      const disable = `${method.slice(0, -".enable".length)}.disable`;
      set(disable, [disable, {}]);
    }
  } else if (method.endsWith(".disable")) {
    undo?.delete(method);
  }
}

// The app is gone: take back what its client left on, newest first and auto-attach last. Not queued and not awaited,
// because a command does not resolve while a JS dialog is open.
function releaseAgentState() {
  for (const [tabId, undo] of agentUndo) {
    const entries = Array.from(undo.values()).reverse();
    const last = entries.filter(([method]) => method === AUTO_ATTACH_OFF[0]);
    for (const [method, params] of [
      ...entries.filter((entry) => !last.includes(entry)),
      ...last,
    ]) {
      void cdp(tabId, method, params).catch(() => {});
    }
  }
  agentUndo.clear();
}
// Whether the app's browser panel is on screen. Frames are encoded only while it is: the agent may be using the tabs
// with nobody watching. The app says `ui_ready` when the panel shows and `ui_gone` when it is hidden or closed.
let uiPresent = false;

// Runtime config synced from the app's panel
const config = {
  format: "jpeg", // "jpeg" | "png"
  quality: 90,
  maxWidth: 1280,
  maxHeight: 800,
  dpr: 2,
  retina: true,
  fpsCap: 60, // 60 (immediate ack) | 30 (33ms ack pacing)
  syncViewport: true,
  screenshotFallback: false,
  focusEmulation: true,
};

// Attach / activate / close all touch several CDP calls; run them one at a time.
let opChain = Promise.resolve();
// Mouse and key input is sent in the order it arrives, even when a mouse press first waits for the <select> check.
let inputChain = Promise.resolve();
let ackChain = Promise.resolve();
let lastAckAt = 0;
let fallbackTimer = null;
let fallbackInFlight = false;

const textEncoder = new TextEncoder();

function enqueue(fn) {
  opChain = opChain.then(fn).catch((err) => {
    console.warn("[thinkite] operation failed", err);
  });
  return opChain;
}

function base64ToUint8Array(b64) {
  if (typeof Uint8Array.fromBase64 === "function") {
    return Uint8Array.fromBase64(b64);
  }
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function socketOpen() {
  return ws !== null && ws.readyState === WebSocket.OPEN;
}

function watching() {
  return socketOpen() && uiPresent;
}

function sendJson(obj) {
  if (socketOpen()) ws.send(JSON.stringify(obj));
}

function sendBinaryFrame(meta, base64Image) {
  if (!socketOpen()) return;
  const headerBytes = textEncoder.encode(JSON.stringify(meta));
  const imgBytes = base64ToUint8Array(base64Image);
  const packet = new Uint8Array(
    4 + headerBytes.byteLength + imgBytes.byteLength,
  );
  const view = new DataView(packet.buffer);
  view.setUint32(0, headerBytes.byteLength, false);
  packet.set(headerBytes, 4);
  packet.set(imgBytes, 4 + headerBytes.byteLength);
  ws.send(packet);
}

function cdp(tabId, method, params = {}) {
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

function effectiveDpr() {
  return config.retina ? Math.min(2, Math.max(1, config.dpr || 1)) : 1;
}

function normalizeUrl(raw) {
  const url = typeof raw === "string" ? raw.trim() : "";
  if (!url) return "";
  return /^(https?:|about:)/i.test(url) ? url : `https://${url}`;
}

// ---- Relay connection: connect on worker start, keep retrying ------------------------------------------------

function connectSocket() {
  if (
    ws &&
    (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)
  )
    return;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  const socket = new WebSocket(WS_URL);
  socket.binaryType = "arraybuffer";
  ws = socket;

  socket.onopen = () => {
    reconnectAttempt = 0;
    if (keepaliveTimer) clearInterval(keepaliveTimer);
    keepaliveTimer = setInterval(() => {
      sendJson({ type: "ping", ts: Date.now() });
    }, 15_000);
    // The UI answers `hello` with `ui_ready` (its panel size and settings), which resumes streaming.
    sendJson({
      type: "hello",
      bootId: BOOT_ID,
      userAgent: navigator.userAgent,
    });
    announceState();
    void enqueue(reconcileOnConnect);
  };

  socket.onclose = () => {
    if (ws !== socket) return;
    ws = null;
    uiPresent = false;
    agentAttached = false;
    clearAgentFocus();
    releaseAgentState();
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    stopFallbackLoop();
    void enqueue(suspendAll);
    scheduleReconnect();
  };

  socket.onmessage = (event) => {
    if (typeof event.data !== "string") return;
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    void handleUiMessage(msg);
  };
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = Math.min(
    RECONNECT_CAP_MS,
    RECONNECT_BASE_MS * 2 ** reconnectAttempt,
  );
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectSocket();
  }, delay);
}

function announceState() {
  const active = activeTabId !== null ? sessions.get(activeTabId) : undefined;
  sendJson({
    type: "status",
    bootId: BOOT_ID,
    attached: Boolean(active),
    activeTabId,
    title: active?.title || "",
    url: active?.url || "",
    tabs: Array.from(sessions.values(), (s) => ({
      tabId: s.tabId,
      title: s.title,
      url: s.url,
    })),
    dialog: active?.dialog || null,
    fileChooser: fileChooserSupport,
    config,
  });
}

// ---- Per-tab viewport & streaming ---------------------------------------------------------------------------

async function applyViewport(tabId) {
  if (config.syncViewport) {
    await cdp(tabId, "Emulation.setDeviceMetricsOverride", {
      width: Math.max(320, Math.round(config.maxWidth)),
      height: Math.max(240, Math.round(config.maxHeight)),
      deviceScaleFactor: effectiveDpr(),
      mobile: false,
    }).catch(() => {});
  } else {
    await cdp(tabId, "Emulation.clearDeviceMetricsOverride").catch(() => {});
  }
}

// Focus emulation makes a page count as visible and focused whatever its tab is doing in the browser. Two things
// need that: the tab on screen (a hidden page paints nothing, so no frames), and a tab the agent is acting in (a
// hidden page gets no animation frames, and Playwright's click waits for two of them before it presses). Any other
// tab is left as the browser has it.
function streamingFocus(tabId) {
  return config.focusEmulation && tabId === activeTabId && watching();
}

function setFocusEmulation(tabId, enabled) {
  return cdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled }).catch(
    () => {},
  );
}

// The agent starts or ends an action in a tab. Not queued and not awaited: the action's own commands follow this
// message, and the browser takes a tab's commands in the order they were sent.
function setAgentFocus(tabId, on) {
  const session = sessions.get(tabId);
  if (!session || session.agentFocus === on) return;
  session.agentFocus = on;
  if (on) void setFocusEmulation(tabId, true);
  else if (!streamingFocus(tabId)) void setFocusEmulation(tabId, false);
}

// The agent is gone (it disconnected, or the app did): no tab is being acted in any more.
function clearAgentFocus() {
  for (const tabId of sessions.keys()) setAgentFocus(tabId, false);
}

async function reapplyOnNavigation(tabId) {
  const session = sessions.get(tabId);
  if (!session) return;
  const now = Date.now();
  if (now - session.lastReapplyAt < 80) return;
  session.lastReapplyAt = now;
  if (streamingFocus(tabId) || session.agentFocus) {
    await setFocusEmulation(tabId, true);
  }
  if (config.syncViewport && socketOpen()) {
    await applyViewport(tabId);
  }
}

async function startStreaming(tabId) {
  const session = sessions.get(tabId);
  if (!session) return;
  session.lastFrameAt = 0;
  if (config.focusEmulation) {
    await cdp(tabId, "Emulation.setFocusEmulationEnabled", {
      enabled: true,
    }).catch(() => {});
  }
  await cdp(tabId, "Page.stopScreencast").catch(() => {});
  await interceptFileChooser(tabId, true);

  const dpr = effectiveDpr();
  const isPng = config.format === "png";
  // Page.startScreencast maxWidth/maxHeight are in PHYSICAL pixels, so multiply by DPR for crisp Retina!
  const maxWidth = Math.max(160, Math.round(config.maxWidth * dpr));
  const maxHeight = Math.max(120, Math.round(config.maxHeight * dpr));

  await cdp(tabId, "Page.startScreencast", {
    format: isPng ? "png" : "jpeg",
    ...(isPng ? {} : { quality: config.quality }),
    maxWidth,
    maxHeight,
    everyNthFrame: 1,
  }).catch((err) => {
    sendJson({
      type: "error",
      message: `startScreencast failed: ${err?.message || err}`,
    });
  });
}

// Stops frames but keeps the debugger attached, so switching back is cheap.
async function stopStreaming(tabId) {
  await cdp(tabId, "Page.stopScreencast").catch(() => {});
  if (!sessions.get(tabId)?.agentFocus) await setFocusEmulation(tabId, false);
  await interceptFileChooser(tabId, false);
}

// Only for the tab on screen in the app: its file dialog would otherwise open in a browser window the person is
// not looking at (or, for a background tab, nowhere). Any other tab keeps the browser's own dialog.
async function interceptFileChooser(tabId, enabled) {
  let support = fileChooserSupport;
  try {
    await cdp(tabId, "Page.setInterceptFileChooserDialog", { enabled });
    if (enabled) support = "ok";
  } catch (err) {
    if (enabled) support = String(err?.message || err);
  }
  if (support !== fileChooserSupport) {
    fileChooserSupport = support;
    announceState();
  }
}

// ---- Page UI the stream cannot show: <select> lists ---------------------------------------------------------

// `send` must not wait for the page to handle the event: only the <select> check may hold the line.
function forwardInput(send) {
  inputChain = inputChain.then(send).catch(() => {});
}

// A page with an open dialog cannot take input; Chrome would queue it and replay it once the dialog closes.
function blockedByDialog(tabId) {
  const session = sessions.get(tabId);
  return !session || Boolean(session.dialog);
}

async function dispatchMouse(tabId, msg) {
  if (blockedByDialog(tabId)) return;
  const session = sessions.get(tabId);
  let select = null;
  if (msg.eventType === "mousePressed") {
    closeSelect(session);
    if (msg.button === "left") select = await guardSelect(tabId, msg.x, msg.y);
  }
  const sent = cdp(tabId, "Input.dispatchMouseEvent", {
    type: msg.eventType,
    x: msg.x,
    y: msg.y,
    button: msg.button || "none",
    buttons: msg.buttons ?? 0,
    clickCount: msg.clickCount ?? 0,
    modifiers: msg.modifiers ?? 0,
    deltaX: msg.deltaX ?? 0,
    deltaY: msg.deltaY ?? 0,
  }).catch(() => {});
  // Not awaited: the next event must not wait for the page to handle this one.
  if (select) void sent.then(() => offerSelect(tabId, select));
}

async function guardSelect(tabId, x, y) {
  const found = cdp(tabId, "Runtime.evaluate", {
    expression: `(${GUARD_SELECT_SCRIPT})(${Number(x)}, ${Number(y)}, ${SELECT_OPTION_LIMIT})`,
  }).then(
    (res) => res?.result?.objectId ?? null,
    () => null,
  );
  const timeout = new Promise((resolve) =>
    setTimeout(() => resolve(null), SELECT_GUARD_TIMEOUT_MS),
  );
  return Promise.race([found, timeout]);
}

async function offerSelect(tabId, objectId) {
  const res = await cdp(tabId, "Runtime.callFunctionOn", {
    objectId,
    functionDeclaration: DESCRIBE_SELECT_SCRIPT,
    returnByValue: true,
  }).catch(() => null);
  const session = sessions.get(tabId);
  const menu = res?.result?.value;
  if (!session || !menu || tabId !== activeTabId || session.dialog) {
    void cdp(tabId, "Runtime.releaseObject", { objectId }).catch(() => {});
    return;
  }
  closeSelect(session);
  session.select = { id: ++selectSeq, objectId };
  sendJson({ type: "select", tabId, id: session.select.id, ...menu });
}

function closeSelect(session) {
  const open = session?.select;
  if (!open) return;
  session.select = null;
  void cdp(session.tabId, "Runtime.releaseObject", {
    objectId: open.objectId,
  }).catch(() => {});
  sendJson({ type: "selectClosed", tabId: session.tabId, id: open.id });
}

async function captureAndSendStill(tabId, source = "still") {
  if (tabId === null || tabId !== activeTabId || !watching()) return;
  try {
    const isPng = config.format === "png";
    const res = await cdp(tabId, "Page.captureScreenshot", {
      format: isPng ? "png" : "jpeg",
      ...(isPng ? {} : { quality: config.quality }),
      fromSurface: true,
      captureBeyondViewport: false,
    });
    if (!res?.data) return;
    const metrics = await cdp(tabId, "Page.getLayoutMetrics").catch(() => null);
    if (tabId !== activeTabId) return;
    const vp = metrics?.cssVisualViewport || metrics?.visualViewport;
    sendBinaryFrame(
      {
        tabId,
        mime: isPng ? "image/png" : "image/jpeg",
        deviceWidth: vp?.clientWidth || config.maxWidth,
        deviceHeight: vp?.clientHeight || config.maxHeight,
        pageScaleFactor: vp?.scale || 1,
        offsetTop: 0,
        source,
        quality: isPng ? 100 : config.quality,
        sentAt: Date.now(),
      },
      res.data,
    );
  } catch {
    // Ignore transient screenshot errors
  }
}

// A static page emits no screencast frame until something changes; send one still so a switch never shows nothing.
function scheduleInitialStill(tabId) {
  setTimeout(() => {
    if (tabId === activeTabId && sessions.get(tabId)?.lastFrameAt === 0) {
      void captureAndSendStill(tabId, "initial");
    }
  }, INITIAL_STILL_MS);
}

function startFallbackLoop() {
  stopFallbackLoop();
  if (!config.screenshotFallback || activeTabId === null) return;
  fallbackTimer = setInterval(async () => {
    const tabId = activeTabId;
    const session = tabId !== null ? sessions.get(tabId) : undefined;
    if (!config.screenshotFallback || !session || fallbackInFlight) return;
    if (Date.now() - session.lastFrameAt < FALLBACK_GRACE_MS) return;
    fallbackInFlight = true;
    try {
      await captureAndSendStill(tabId, "fallback");
    } finally {
      fallbackInFlight = false;
    }
  }, FALLBACK_INTERVAL_MS);
}

function stopFallbackLoop() {
  if (fallbackTimer) {
    clearInterval(fallbackTimer);
    fallbackTimer = null;
  }
  fallbackInFlight = false;
}

// ---- Tab lifecycle (always called through enqueue) ----------------------------------------------------------

// `quiet`: a tab found in the group that cannot be taken is no news for the panel.
async function attachTab(tab, { quiet = false } = {}) {
  if (sessions.has(tab.id)) return true;
  try {
    await chrome.debugger.attach({ tabId: tab.id }, PROTOCOL_VERSION);
  } catch (err) {
    // The browser keeps the debugger on a tab while this worker restarts, and then refuses a second attach. A tab
    // that still answers is taken as it is, minus what the last worker left running on it.
    const held = await cdp(tab.id, "Target.getTargetInfo").then(
      () => true,
      () => false,
    );
    if (!held) {
      if (!quiet)
        sendJson({
          type: "error",
          message: `debugger.attach failed: ${err?.message || err}`,
        });
      return false;
    }
    await cdp(tab.id, "Page.stopScreencast").catch(() => {});
    await cdp(tab.id, "Emulation.setFocusEmulationEnabled", {
      enabled: false,
    }).catch(() => {});
    await cdp(tab.id, "Target.setAutoAttach", {
      autoAttach: false,
      waitForDebuggerOnStart: false,
      flatten: true,
    }).catch(() => {});
  }
  sessions.set(tab.id, {
    tabId: tab.id,
    windowId: tab.windowId,
    title: tab.title || "",
    url: tab.url || tab.pendingUrl || "",
    grouped: false,
    lastFrameAt: 0,
    lastReapplyAt: 0,
    agentFocus: false,
    dialog: null,
    select: null,
    fileChooser: null,
  });
  // A discarded tab loses its debugger session.
  await chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {});
  await cdp(tab.id, "Page.enable").catch(() => {});
  await applyViewport(tab.id);
  return true;
}

async function activateTab(tabId) {
  if (!sessions.has(tabId)) return;
  const prev = activeTabId;
  if (prev === tabId) {
    announceState();
    return;
  }
  if (prev !== null && sessions.has(prev)) {
    closeSelect(sessions.get(prev));
    await stopStreaming(prev);
  }
  activeTabId = tabId;
  // Announce before the first frame so the UI knows which tab the frames belong to.
  announceState();
  if (!watching()) return;
  await startStreaming(tabId);
  scheduleInitialStill(tabId);
  startFallbackLoop();
}

// The app lets go of a tab. `close` closes it in the browser. `detach` gives it back to the person as it was (they
// took it out of the app's group): its own size, no debugger. With neither the tab is already gone, or the browser
// took the debugger away, and only the app's record of it goes.
async function releaseTab(tabId, { close = false, detach = false } = {}) {
  const session = sessions.get(tabId);
  if (!session) return;
  // The tab that takes over the screen is the one after it in the tab strip, else the one before, as in a browser.
  const order = Array.from(sessions.keys());
  const at = order.indexOf(tabId);
  const next = order[at + 1] ?? order[at - 1];
  sessions.delete(tabId);
  agentUndo.delete(tabId);
  const wasActive = activeTabId === tabId;
  if (wasActive) activeTabId = null;

  if (close) {
    closingTabs.add(tabId);
    await chrome.tabs.remove(tabId).catch(() => closingTabs.delete(tabId));
  } else {
    if (detach) {
      if (wasActive) {
        await cdp(tabId, "Page.stopScreencast").catch(() => {});
        await interceptFileChooser(tabId, false);
      }
      await cdp(tabId, "Emulation.clearDeviceMetricsOverride").catch(() => {});
      await cdp(tabId, "Emulation.setFocusEmulationEnabled", {
        enabled: false,
      }).catch(() => {});
      await chrome.debugger.detach({ tabId }).catch(() => {});
    }
    await chrome.tabs.update(tabId, { autoDiscardable: true }).catch(() => {});
  }

  if (wasActive) {
    if (next !== undefined) {
      await activateTab(next);
      return;
    }
    stopFallbackLoop();
  }
  announceState();
}

// ---- The app's tab group -------------------------------------------------------------------------------------
//
// The app's tabs sit in one group in the browser's tab strip, and the group is what says which tabs are the app's:
// a tab in it is held (debugger attached, shown in the panel), a tab outside it is the person's. The app puts the
// tabs it opens there; the person can drag a tab out to take it back, or drag one of their own in to hand it over.
// The group is known by its title, so renaming it is the same as dissolving it. Not in this rule: a tab in a popup
// window, and any tab in a browser without tab groups (neither can be in a group, so they are held without one).
const GROUP_TITLE = "🪁 Thinkite";
const GROUP_COLOR = "blue";
// A drag passes through groups before it ends: wait for the tab to stay put.
const GROUP_SETTLE_MS = 500;
// While a tab is being dragged the browser refuses changes to its tab strip.
const UNGROUP_RETRY_MS = 400;
const UNGROUP_TRIES = 6;

async function inAppGroup(tab) {
  if (!chrome.tabGroups || typeof tab.groupId !== "number" || tab.groupId < 0)
    return false;
  const group = await chrome.tabGroups.get(tab.groupId).catch(() => null);
  return group?.title === GROUP_TITLE;
}

async function joinGroup(tab) {
  if (!chrome.tabGroups || !chrome.tabs.group) return;
  try {
    const [group] = await chrome.tabGroups.query({
      title: GROUP_TITLE,
      windowId: tab.windowId,
    });
    if (group) {
      await chrome.tabs.group({ groupId: group.id, tabIds: [tab.id] });
    } else {
      const groupId = await chrome.tabs.group({
        tabIds: [tab.id],
        createProperties: { windowId: tab.windowId },
      });
      // A new group starts folded, out of the way of the person's own tabs; after that it is theirs to open and
      // close. Folding a group that holds the window's active tab would move the person to another tab, so then
      // it is left open.
      const now = await chrome.tabs.get(tab.id).catch(() => null);
      await chrome.tabGroups.update(groupId, {
        title: GROUP_TITLE,
        color: GROUP_COLOR,
        collapsed: now?.active !== true,
      });
    }
    const session = sessions.get(tab.id);
    if (session) session.grouped = true;
  } catch {
    // not a window that has groups, or the tab is already gone
  }
}

// Puts a tab the app does not hold back among the person's own. Not awaited by its callers: it may have to wait for
// a drag to end.
async function leaveGroup(tabId) {
  for (let attempt = 0; attempt < UNGROUP_TRIES; attempt++) {
    if (sessions.has(tabId)) return;
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab || !(await inAppGroup(tab))) return;
    try {
      await chrome.tabs.ungroup(tabId);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, UNGROUP_RETRY_MS));
    }
  }
}

/**
 * Makes one tab agree with the group (always through enqueue). `show`: a tab that is taken becomes the one on screen.
 * A tab is only taken while the app is there: a browser that starts with the group restored attaches nothing.
 */
async function reconcileTab(tabId, { show = false } = {}) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return;
  const inGroup = await inAppGroup(tab);
  const session = sessions.get(tabId);
  if (session) {
    if (inGroup) session.grouped = true;
    else if (session.grouped) await releaseTab(tabId, { detach: true });
    return;
  }
  if (!inGroup || !socketOpen()) return;
  if (await attachTab(tab, { quiet: true })) {
    sessions.get(tabId).grouped = true;
    await syncOrder();
    if (show || activeTabId === null) await activateTab(tabId);
    else announceState();
    return;
  }
  // A web page that cannot be taken (the browser's store, a tab another debugger holds) goes back out, so the group
  // shows only what the app has. A page of the browser itself, such as a new tab, may stay: it is taken once it
  // goes to a web page (tabs.onUpdated).
  if (/^https?:/i.test(tab.url || tab.pendingUrl || "")) void leaveGroup(tabId);
}

async function reconcileAll() {
  if (!chrome.tabGroups) return;
  const groups = await chrome.tabGroups
    .query({ title: GROUP_TITLE })
    .catch(() => []);
  const grouped = new Set();
  for (const group of groups) {
    const tabs = await chrome.tabs.query({ groupId: group.id }).catch(() => []);
    for (const tab of tabs) if (tab.id !== undefined) grouped.add(tab.id);
  }
  for (const tabId of grouped) await reconcileTab(tabId);
  for (const tabId of Array.from(sessions.keys()))
    if (!grouped.has(tabId)) await reconcileTab(tabId);
}

// Once per worker: after the group's tabs are taken, a tab that still has this extension's debugger on it is one the
// last worker held and nothing accounts for now (it left the group meanwhile, or sits in a popup window).
let straysDropped = false;
async function reconcileOnConnect() {
  if (!socketOpen()) return;
  await reconcileAll();
  if (straysDropped || !chrome.debugger.getTargets) return;
  straysDropped = true;
  const targets = await chrome.debugger.getTargets().catch(() => []);
  for (const target of targets) {
    if (!target.attached || target.tabId === undefined) continue;
    if (sessions.has(target.tabId)) continue;
    // Fails, harmlessly, for a tab that someone else is debugging.
    await chrome.debugger.detach({ tabId: target.tabId }).catch(() => {});
  }
}

const settleTimers = new Map();
function reconcileSoon(tabId) {
  clearTimeout(settleTimers.get(tabId));
  settleTimers.set(
    tabId,
    setTimeout(() => {
      settleTimers.delete(tabId);
      void enqueue(() => reconcileTab(tabId, { show: true }));
    }, GROUP_SETTLE_MS),
  );
}
let settleAllTimer = null;
function reconcileAllSoon() {
  clearTimeout(settleAllTimer);
  settleAllTimer = setTimeout(() => {
    settleAllTimer = null;
    void enqueue(reconcileAll);
  }, GROUP_SETTLE_MS);
}

/**
 * Puts the held tabs in the order the browser shows them: by window, then by place in the tab strip. The panel draws
 * them in this order, so the group in the browser and the tabs in the panel read the same. Always through enqueue.
 * Answers whether the order changed. Nothing moves while a tab's place is unknown (it is on its way out).
 */
async function syncOrder() {
  const before = Array.from(sessions.keys());
  const tabs = await Promise.all(
    before.map((tabId) => chrome.tabs.get(tabId).catch(() => null)),
  );
  if (tabs.some((tab) => typeof tab?.index !== "number")) return false;
  const place = new Map(tabs.map((tab) => [tab.id, tab]));
  const after = before
    .filter((tabId) => sessions.has(tabId))
    .sort((a, b) => {
      const x = place.get(a);
      const y = place.get(b);
      return x.windowId - y.windowId || x.index - y.index;
    });
  for (const tabId of after)
    sessions.get(tabId).windowId = place.get(tabId).windowId;
  if (after.every((tabId, i) => tabId === before[i])) return false;
  const held = new Map(sessions);
  for (const tabId of after) sessions.delete(tabId);
  for (const tabId of after) sessions.set(tabId, held.get(tabId));
  return true;
}

// The browser reports every step of a drag; the panel follows once it rests.
const ORDER_SETTLE_MS = 150;
let orderTimer = null;
function orderSoon() {
  clearTimeout(orderTimer);
  orderTimer = setTimeout(() => {
    orderTimer = null;
    void enqueue(async () => {
      if (await syncOrder()) announceState();
    });
  }, ORDER_SETTLE_MS);
}

async function createTab(rawUrl) {
  const url = normalizeUrl(rawUrl) || "about:blank";
  let tab;
  try {
    tab = await chrome.tabs.create({ url, active: false });
  } catch {
    // No browser window is open (macOS keeps the app running without one).
    const win = await chrome.windows
      .create({ url, focused: false })
      .catch(() => null);
    tab = win?.tabs?.[0];
  }
  if (!tab?.id) {
    sendJson({ type: "error", message: "tabs.create failed" });
    return null;
  }
  if (await attachTab(tab)) {
    await joinGroup(tab);
    await syncOrder();
    await activateTab(tab.id);
    return tab.id;
  }
  await chrome.tabs.remove(tab.id).catch(() => {});
  return null;
}

/**
 * A tab that one of our pages opened (target=_blank, window.open). It joins the app like a tab the app opened and
 * becomes the one on screen. The click came through CDP, but Chrome still treats the new tab as the user's: it takes
 * over the window's active tab, so the user gets their own tab back. (Chrome also shows the browser window, which
 * puts the browser in front of the app: see onCreatedNavigationTarget.)
 */
async function adoptOpenedTab(tabId, openerTabId) {
  if (!sessions.has(openerTabId) || sessions.has(tabId)) return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return;

  // A popup window (window.open with a size) has no other tab to go back to.
  const win = await chrome.windows.get(tab.windowId).catch(() => null);
  if (win?.type === "normal") {
    const entry = activeTabs.get(tab.windowId);
    const previous = entry?.current === tabId ? entry.previous : entry?.current;
    if (tab.active && previous !== undefined && previous !== tabId) {
      await chrome.tabs.update(previous, { active: true }).catch(() => {});
    }
  }

  if (await attachTab(tab)) {
    // Chrome puts a tab opened from a grouped tab in that group itself; this marks it as seen there.
    await joinGroup(tab);
    await syncOrder();
    await activateTab(tabId);
  }
}

async function closeTab(tabId) {
  const session = sessions.get(tabId);
  if (!session) return;
  await releaseTab(tabId, { close: true });
}

// The app went away: stop encoding frames and give the tabs their real size back, but stay attached.
async function suspendAll() {
  if (socketOpen()) return;
  for (const tabId of Array.from(sessions.keys())) {
    if (tabId === activeTabId) await stopStreaming(tabId);
    await cdp(tabId, "Emulation.clearDeviceMetricsOverride").catch(() => {});
  }
}

async function resumeAll() {
  for (const tabId of Array.from(sessions.keys())) {
    await applyViewport(tabId);
  }
  const tabId = activeTabId;
  // The panel may have gone again while this waited its turn.
  if (tabId === null || !watching()) return;
  await startStreaming(tabId);
  void captureAndSendStill(tabId, "initial");
  startFallbackLoop();
}

// ---- Messages from the app ------------------------------------------------------------------------------

async function handleUiMessage(msg) {
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "ui_ready") {
    uiPresent = true;
    if (msg.config) Object.assign(config, msg.config);
    announceState();
    await enqueue(resumeAll);
    return;
  }

  // Nobody is looking at the panel: stop encoding frames. The tabs stay attached at the panel's size, for the agent
  // and for the panel's return (`ui_ready`).
  if (msg.type === "ui_gone") {
    uiPresent = false;
    stopFallbackLoop();
    await enqueue(async () => {
      if (uiPresent || activeTabId === null) return;
      closeSelect(sessions.get(activeTabId));
      await stopStreaming(activeTabId);
    });
    return;
  }

  if (msg.type === "config") {
    const prevSync = config.syncViewport;
    const prevFallback = config.screenshotFallback;
    const prevFocus = config.focusEmulation;
    const prevRetina = config.retina;
    const streamChanged =
      (msg.maxWidth !== undefined && msg.maxWidth !== config.maxWidth) ||
      (msg.maxHeight !== undefined && msg.maxHeight !== config.maxHeight) ||
      (msg.quality !== undefined && msg.quality !== config.quality) ||
      (msg.format !== undefined && msg.format !== config.format) ||
      (msg.retina !== undefined && msg.retina !== config.retina);

    Object.assign(config, msg);
    const focusChanged = config.focusEmulation !== prevFocus;
    const viewportChanged =
      config.syncViewport !== prevSync ||
      config.retina !== prevRetina ||
      streamChanged;

    await enqueue(async () => {
      const tabId = activeTabId;
      if (focusChanged && tabId !== null && watching()) {
        await setFocusEmulation(
          tabId,
          config.focusEmulation || Boolean(sessions.get(tabId)?.agentFocus),
        );
      }
      if (viewportChanged) {
        for (const id of Array.from(sessions.keys())) await applyViewport(id);
      }
      if (streamChanged && tabId !== null && watching()) {
        await startStreaming(tabId);
        void captureAndSendStill(tabId, "resize");
      }
    });
    if (config.screenshotFallback !== prevFallback) {
      if (config.screenshotFallback) startFallbackLoop();
      else stopFallbackLoop();
    }
    return;
  }

  if (msg.type === "tab") {
    if (msg.action === "create") {
      let created = null;
      await enqueue(async () => {
        created = await createTab(msg.url);
      });
      // Only the agent bridge asks to be told which tab its request made.
      if (msg.requestId !== undefined)
        sendJson({
          type: "tabCreated",
          requestId: msg.requestId,
          tabId: created,
        });
    } else if (msg.action === "activate")
      await enqueue(() => activateTab(msg.tabId));
    else if (msg.action === "close") await enqueue(() => closeTab(msg.tabId));
    return;
  }

  // The files the person picked in the app's own file dialog (shown by the app's main process).
  if (msg.type === "fileChooser") {
    const session = sessions.get(msg.tabId);
    const pending = session?.fileChooser;
    if (!pending) return;
    session.fileChooser = null;
    const files = Array.isArray(msg.files)
      ? msg.files.filter((file) => typeof file === "string")
      : [];
    if (files.length === 0) return;
    await cdp(msg.tabId, "DOM.setFileInputFiles", {
      files,
      backendNodeId: pending.backendNodeId,
    }).catch((err) => {
      sendJson({
        type: "error",
        message: `setFileInputFiles failed: ${err?.message || err}`,
      });
    });
    return;
  }

  // ---- Agent channel (experiment) ----
  if (msg.type === "agent") {
    agentAttached = Boolean(msg.attached);
    if (!agentAttached) clearAgentFocus();
    return;
  }
  if (msg.type === "agentFocus") {
    setAgentFocus(msg.tabId, Boolean(msg.on));
    return;
  }
  // One CDP command for an attached tab, or for a child session of it. A plain pass-through: what may be sent is
  // decided in the app (cdp-bridge.js). Not awaited and outside every queue, because a command does not resolve
  // while a JS dialog is open.
  if (msg.type === "cdp") {
    const reply = (extra) =>
      sendJson({ type: "cdpResult", id: msg.id, ...extra });
    if (!sessions.has(msg.tabId)) {
      reply({ error: "Tab is not attached" });
      return;
    }
    const target = msg.sessionId
      ? { tabId: msg.tabId, sessionId: msg.sessionId }
      : { tabId: msg.tabId };
    if (!msg.sessionId) noteAgentCommand(msg.tabId, msg.method, msg.params);
    const connection = ws;
    chrome.debugger.sendCommand(target, msg.method, msg.params || {}).then(
      (result) => {
        // Only while this is still the connection the command came on: after it closed, the tab was cleaned up.
        if (!msg.sessionId && ws === connection) {
          noteAgentCommand(msg.tabId, msg.method, msg.params, result || {});
        }
        reply({ result: result || {} });
      },
      (err) => reply({ error: err?.message || String(err) }),
    );
    return;
  }

  // Development aid: pick up edited extension files without a trip to chrome://extensions.
  if (msg.type === "dev_reload") {
    chrome.runtime.reload();
    return;
  }

  // Everything below acts on the tab the UI is showing.
  const tabId = activeTabId;
  if (tabId === null) return;
  const session = sessions.get(tabId);

  switch (msg.type) {
    case "mouse": {
      forwardInput(() => dispatchMouse(tabId, msg));
      break;
    }
    case "dialog": {
      if (!session?.dialog) break;
      // Page.javascriptDialogClosed clears it; a failure means the dialog is already gone.
      await cdp(tabId, "Page.handleJavaScriptDialog", {
        accept: Boolean(msg.accept),
        ...(typeof msg.promptText === "string"
          ? { promptText: msg.promptText }
          : {}),
      }).catch(() => {
        session.dialog = null;
        announceState();
      });
      break;
    }
    case "select": {
      const open = session?.select;
      if (!open || open.id !== msg.id) break;
      if (Number.isInteger(msg.index)) {
        await cdp(tabId, "Runtime.callFunctionOn", {
          objectId: open.objectId,
          functionDeclaration: CHOOSE_SELECT_SCRIPT,
          arguments: [{ value: msg.index }],
          userGesture: true,
        }).catch(() => {});
      }
      closeSelect(session);
      break;
    }
    case "key": {
      forwardInput(() => {
        if (blockedByDialog(tabId)) return;
        void cdp(tabId, "Input.dispatchKeyEvent", {
          type: msg.eventType,
          key: msg.key,
          code: msg.code,
          windowsVirtualKeyCode: msg.keyCode,
          nativeVirtualKeyCode: msg.keyCode,
          modifiers: msg.modifiers ?? 0,
          ...(msg.text ? { text: msg.text, unmodifiedText: msg.text } : {}),
          ...(msg.commands ? { commands: msg.commands } : {}),
        }).catch(() => {});
      });
      break;
    }
    case "insertText": {
      if (typeof msg.text !== "string" || msg.text.length === 0) break;
      forwardInput(() => {
        if (blockedByDialog(tabId)) return;
        void cdp(tabId, "Input.insertText", { text: msg.text }).catch(() => {});
      });
      break;
    }
    case "navigate": {
      if (msg.action === "goto" && msg.url) {
        await cdp(tabId, "Page.navigate", { url: normalizeUrl(msg.url) }).catch(
          () => {},
        );
      } else if (msg.action === "reload") {
        await cdp(tabId, "Page.reload").catch(() => {});
      } else if (msg.action === "back" || msg.action === "forward") {
        const hist = await cdp(tabId, "Page.getNavigationHistory").catch(
          () => null,
        );
        if (hist && Array.isArray(hist.entries)) {
          const nextIdx = hist.currentIndex + (msg.action === "back" ? -1 : 1);
          const entry = hist.entries[nextIdx];
          if (entry) {
            await cdp(tabId, "Page.navigateToHistoryEntry", {
              entryId: entry.id,
            }).catch(() => {});
          }
        }
      }
      break;
    }
    case "focusChrome": {
      await cdp(tabId, "Emulation.clearDeviceMetricsOverride").catch(() => {});
      if (session?.windowId != null) {
        await chrome.windows
          .update(session.windowId, { focused: true, state: "normal" })
          .catch(() => {});
      }
      await chrome.tabs.update(tabId, { active: true }).catch(() => {});
      break;
    }
    case "captureStill": {
      await captureAndSendStill(tabId, "manual");
      break;
    }
  }
}

// ---- Browser events -----------------------------------------------------------------------------------------

// Re-apply viewport override across navigations (fixes cross-origin process swap resetting viewport!)
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const session = sessions.get(tabId);
  // The tab went into or out of a group, or a page in a group that could not be taken has moved on.
  if (
    changeInfo.groupId !== undefined ||
    (!session && changeInfo.url && tab?.groupId >= 0)
  )
    reconcileSoon(tabId);
  if (!session) return;
  if (changeInfo.groupId !== undefined) orderSoon();
  if (changeInfo.title || changeInfo.url) {
    session.title = tab.title || session.title;
    session.url = tab.url || session.url;
    announceState();
  }
  if (
    changeInfo.status === "loading" ||
    changeInfo.status === "complete" ||
    changeInfo.url
  ) {
    void reapplyOnNavigation(tabId);
  }
});

// One of our tabs was moved in the tab strip, or to another window.
chrome.tabs.onMoved.addListener((tabId) => {
  if (sessions.has(tabId)) orderSoon();
});
chrome.tabs.onAttached.addListener((tabId) => {
  if (sessions.has(tabId)) orderSoon();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  closingTabs.delete(tabId);
  if (sessions.has(tabId)) void enqueue(() => releaseTab(tabId));
});

// The active tab of each window and the one before it, to give a window back its tab after one of ours opens a new one.
const activeTabs = new Map(); // windowId -> { current, previous? }
chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  const entry = activeTabs.get(windowId);
  if (entry?.current !== tabId) {
    activeTabs.set(windowId, {
      current: tabId,
      ...(entry ? { previous: entry.current } : {}),
    });
  }
});
chrome.windows.onRemoved.addListener((windowId) => activeTabs.delete(windowId));
void chrome.tabs.query({ active: true }).then((tabs) => {
  for (const tab of tabs) {
    if (tab.id !== undefined && !activeTabs.has(tab.windowId))
      activeTabs.set(tab.windowId, { current: tab.id });
  }
});

// Not chrome.tabs.onCreated: a new tab's openerTabId names the window's ACTIVE tab, not the background tab whose
// link was clicked. webNavigation reports the real source tab.
chrome.webNavigation.onCreatedNavigationTarget.addListener(
  ({ sourceTabId, tabId }) => {
    if (!sessions.has(sourceTabId)) return;
    // Chrome shows the browser window for a tab a page opens, which puts the browser in front of the app. Nothing here
    // can undo that (chrome.windows.update({ focused: false }) has no effect on macOS), so tell the app at once: it
    // comes back to the front if the person was using it.
    sendJson({ type: "popup", tabId });
    void enqueue(() => adoptOpenedTab(tabId, sourceTabId));
  },
);

chrome.debugger.onDetach.addListener((source, reason) => {
  const tabId = source.tabId;
  if (tabId === undefined || !sessions.has(tabId)) return;
  void enqueue(async () => {
    await releaseTab(tabId);
    // The person stopped the debugging from the browser's own bar: the tab is theirs again, so it leaves the group
    // (left there, it would be taken again).
    if (reason === "canceled_by_user") void leaveGroup(tabId);
  });
});

// A group was renamed, to or away from the app's title.
chrome.tabGroups?.onUpdated?.addListener(() => reconcileAllSoon());

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (
    agentAttached &&
    method !== "Page.screencastFrame" &&
    tabId !== undefined &&
    sessions.has(tabId)
  ) {
    sendJson({
      type: "cdpEvent",
      tabId,
      sessionId: source.sessionId,
      method,
      params,
    });
  }
  // Child sessions exist only because the agent asked for them (Target.setAutoAttach); nothing below is for them.
  if (source.sessionId) return;
  // The app already closed this tab: let it go without asking.
  if (method === "Page.javascriptDialogOpening" && closingTabs.has(tabId)) {
    void cdp(tabId, "Page.handleJavaScriptDialog", { accept: true }).catch(
      () => {},
    );
    return;
  }
  const session = tabId !== undefined ? sessions.get(tabId) : undefined;
  if (!session) return;

  // alert / confirm / prompt / beforeunload. The browser shows these outside the page (for a background tab, not at
  // all) and the page stays blocked until one is answered, so the app shows and answers them.
  if (method === "Page.javascriptDialogOpening") {
    closeSelect(session);
    session.dialog = {
      type: params?.type || "alert",
      message: params?.message || "",
      defaultPrompt: params?.defaultPrompt || "",
    };
    announceState();
    return;
  }
  if (method === "Page.javascriptDialogClosed") {
    if (session.dialog) {
      session.dialog = null;
      announceState();
    }
    return;
  }

  if (method === "Page.fileChooserOpened") {
    if (params?.backendNodeId === undefined) return;
    session.fileChooser = { backendNodeId: params.backendNodeId };
    sendJson({
      type: "fileChooser",
      tabId,
      multiple: params.mode === "selectMultiple",
    });
    return;
  }

  // Main-frame navigation also re-applies viewport override & focus emulation immediately
  if (
    method === "Page.frameNavigated" &&
    params?.frame &&
    !params.frame.parentId
  ) {
    // The old document took its <select> and file input with it.
    if (session.select) {
      sendJson({ type: "selectClosed", tabId, id: session.select.id });
      session.select = null;
    }
    session.fileChooser = null;
    if (params.frame.url) {
      session.url = params.frame.url;
      announceState();
    }
    void reapplyOnNavigation(tabId);
    return;
  }

  if (method === "Page.screencastFrame" && params?.data) {
    const now = Date.now();

    // 60fps mode: ack immediately (0ms delay) BEFORE base64 decoding so Chromium pipelines the next frame ASAP!
    const sessionId = params.sessionId;
    if (config.fpsCap >= 60) {
      void cdp(tabId, "Page.screencastFrameAck", { sessionId }).catch(() => {});
    } else {
      const pacingMs = Math.round(1000 / Math.max(1, config.fpsCap));
      ackChain = ackChain.then(async () => {
        const wait = Math.max(0, pacingMs - (Date.now() - lastAckAt));
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        lastAckAt = Date.now();
        await cdp(tabId, "Page.screencastFrameAck", { sessionId }).catch(
          () => {},
        );
      });
    }

    // A late frame from a tab that was just switched away from: acked above, not forwarded.
    if (tabId !== activeTabId || !uiPresent) return;
    session.lastFrameAt = now;

    const meta = params.metadata || {};
    const isPng = config.format === "png";

    sendBinaryFrame(
      {
        tabId,
        mime: isPng ? "image/png" : "image/jpeg",
        deviceWidth: meta.deviceWidth || config.maxWidth,
        deviceHeight: meta.deviceHeight || config.maxHeight,
        pageScaleFactor: meta.pageScaleFactor || 1,
        offsetTop: meta.offsetTop || 0,
        source: "screencast",
        quality: isPng ? 100 : config.quality,
        sentAt: now,
      },
      params.data,
    );
  }
});

// ---- Startup: connect without waiting for a click -----------------------------------------------------------

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM) connectSocket();
});
chrome.runtime.onStartup.addListener(() => connectSocket());
chrome.runtime.onInstalled.addListener(() => connectSocket());

void chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 });
connectSocket();
