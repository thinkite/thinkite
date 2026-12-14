// The session panel's browser shows tabs of the user's own, signed-in
// browser: the Thinkite extension there streams the tab on screen
// (`Page.startScreencast` over `chrome.debugger`) and takes the panel's
// mouse and keys back. This is the meeting point, three WebSocket paths on
// the app's own server:
//
//   /browser/ext   the extension's service worker (one browser at a time)
//   /browser/ui    the app's window (src/lib/browser); frames only while the
//                  panel is on screen
//   /browser/cdp   a CDP client for the agent's tools (./bridge)
//
// Frames and input pass through untouched; a frame is a binary message
// (uint32 header length, JSON header, then the JPEG bytes), everything else
// is JSON text. A few messages end here instead of being passed on: the
// bridge's own traffic, the file dialog, and the notice that a page opened
// a tab. Moved from the screencast-spike repository (electron/main.js).

import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { type RawData, type WebSocket, WebSocketServer } from "ws";
import { CdpBridge, type ExtensionMessage } from "./bridge";

/** How long around a page-opened tab the browser coming to the front is put
 *  down to that tab. */
const RECLAIM_FOCUS_MS = 1500;

export type BrowserRole = "ext" | "ui" | "cdp";

const ROLES: Record<string, BrowserRole> = {
  "/browser/ext": "ext",
  "/browser/ui": "ui",
  "/browser/cdp": "cdp",
};

/** What the relay needs of the app around it (Electron, in server/index). */
export interface RelayHost {
  /** This server's own `Host` values (`127.0.0.1:5199`, `localhost:5199`). */
  serverHosts: readonly string[];
  /** The request guard of the app's own page (server/request-guard). */
  isAppPage(headers: IncomingHttpHeaders): boolean;
  /** Whether the app's window has the keyboard. */
  isAppFocused(): boolean;
  /** Bring the app's window back to the front. */
  focusApp(): void;
  /** The app's own file dialog; no paths when it was cancelled. */
  pickFiles(multiple: boolean): Promise<string[]>;
  log?(line: string): void;
}

/** Sent to the panel when no extension is connected. */
const NO_EXTENSION = JSON.stringify({
  type: "status",
  attached: false,
  disconnected: true,
  activeTabId: null,
  tabs: [],
});

export class BrowserRelay {
  readonly bridge: CdpBridge;
  // JPEGs are already compressed: deflate would only add latency and a
  // hidden queue of frames.
  private readonly wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
  });
  private ext: WebSocket | null = null;
  private ui: WebSocket | null = null;
  private lastBlurAt = 0;
  private reclaimUntil = 0;
  private fileDialogOpen = false;
  // Tells a restart of the extension's service worker (new bootId, its tab
  // list gone) from an ordinary reconnect.
  private lastBootId: number | null = null;
  /** The extension's latest `status`, for a panel that connects later. */
  private lastStatus: string | null = null;

  constructor(private readonly host: RelayHost) {
    this.bridge = new CdpBridge({
      sendToExtension: (message) => this.toExtension(message),
      log: (line) => this.log(line),
    });
  }

  private log(line: string): void {
    (this.host.log ?? console.log)(line);
  }

  get extensionConnected(): boolean {
    return this.ext !== null;
  }

  /** Where a CDP client finds the bridge; `base` is this server's ws://
   *  address. The token is made at start and never leaves the process. */
  cdpEndpoint(base: string): string {
    return `${base}/browser/cdp?token=${this.bridge.token}`;
  }

  /**
   * Takes a WebSocket upgrade for one of the paths above; false for any
   * other path. A WebSocket is not held to the same-origin policy, so each
   * role is checked here: without that any web page could drive the user's
   * signed-in tabs. (Other local programs are not stopped by this: the
   * extension's side needs pairing for that.)
   */
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const role = ROLES[url.pathname];
    if (role === undefined) return false;
    if (!this.admits(role, req.headers, url)) {
      this.log(
        `[browser] refused a ${role} connection (origin "${req.headers.origin ?? ""}")`,
      );
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return true;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      if (role === "ext") this.acceptExtension(ws);
      else if (role === "ui") this.acceptPanel(ws);
      else
        this.bridge.acceptClient(ws, {
          dialogs:
            url.searchParams.get("dialogs") === "agent" ? "agent" : "person",
        });
    });
    return true;
  }

  private admits(
    role: BrowserRole,
    headers: IncomingHttpHeaders,
    url: URL,
  ): boolean {
    if (role === "ui") return this.host.isAppPage(headers);
    // A domain rebound to 127.0.0.1 names itself here, not this server.
    if (!this.host.serverHosts.includes(headers.host ?? "")) return false;
    const origin = headers.origin ?? "";
    // Browsers always send Origin, so a page cannot pass for an extension.
    if (role === "ext") return origin.startsWith("chrome-extension://");
    // The agent's client is a local program: no Origin (a page always
    // sends one), and it must know the token.
    return (
      origin === "" && this.bridge.checkToken(url.searchParams.get("token"))
    );
  }

  private toExtension(message: object): boolean {
    if (this.ext === null || this.ext.readyState !== this.ext.OPEN)
      return false;
    this.ext.send(JSON.stringify(message));
    return true;
  }

  private acceptExtension(socket: WebSocket): void {
    if (this.ext !== null && this.ext !== socket) this.ext.close();
    this.ext = socket;
    this.log("[browser] extension connected");

    socket.on("message", (data: RawData, isBinary: boolean) => {
      if (!isBinary) {
        let msg: ExtensionMessage | null = null;
        try {
          msg = JSON.parse(data.toString()) as ExtensionMessage;
        } catch {
          // not ours to read: the panel gets it as it is
        }
        if (msg !== null && typeof msg === "object") {
          if (msg.type === "ping") return;
          if (msg.type === "hello" || msg.type === "status") this.noteBoot(msg);
          if (msg.type === "status") this.lastStatus = data.toString();
          if (this.bridge.onExtensionMessage(msg)) return;
          if (msg.type === "popup") {
            this.onPopupOpened();
            return;
          }
          if (msg.type === "fileChooser") {
            void this.onFileChooser(msg);
            return;
          }
          // The extension asks who is watching: nobody, when no panel is.
          if (msg.type === "hello" && !this.panelOpen())
            this.toExtension({ type: "ui_gone" });
        }
      }
      if (this.panelOpen()) this.ui?.send(data, { binary: isBinary });
    });

    socket.on("close", () => {
      this.log("[browser] extension disconnected");
      if (this.ext !== socket) return;
      this.ext = null;
      this.lastStatus = null;
      this.bridge.onExtensionGone();
      if (this.panelOpen()) this.ui?.send(NO_EXTENSION);
    });
  }

  private panelOpen(): boolean {
    return this.ui !== null && this.ui.readyState === this.ui.OPEN;
  }

  private acceptPanel(socket: WebSocket): void {
    if (this.ui !== null && this.ui !== socket) this.ui.close();
    this.ui = socket;
    // The tab list as it stands; the panel then says whether it is on
    // screen (`ui_ready`) or not (`ui_gone`), which the extension gets.
    if (this.ext === null) socket.send(NO_EXTENSION);
    else if (this.lastStatus !== null) socket.send(this.lastStatus);

    socket.on("message", (data: RawData, isBinary: boolean) => {
      if (this.ext !== null && this.ext.readyState === this.ext.OPEN)
        this.ext.send(data, { binary: isBinary });
    });

    socket.on("close", () => {
      if (this.ui !== socket) return;
      this.ui = null;
      // Nobody is looking: the extension stops encoding frames, and keeps
      // its tabs for the agent and for the panel's return.
      this.toExtension({ type: "ui_gone" });
    });
  }

  private noteBoot(msg: ExtensionMessage): void {
    if (typeof msg.bootId !== "number" || msg.bootId === this.lastBootId)
      return;
    if (this.lastBootId !== null)
      this.log("[browser] the extension's service worker restarted");
    this.lastBootId = msg.bootId;
  }

  // ---- A page opened a tab -----------------------------------------------

  /** The app's window lost the keyboard (wired to its `blur`). */
  noteAppBlur(): void {
    this.lastBlurAt = Date.now();
    if (this.lastBlurAt < this.reclaimUntil) this.reclaimFocus();
  }

  private reclaimFocus(): void {
    this.reclaimUntil = 0;
    this.host.focusApp();
  }

  /**
   * One of our pages opened a tab (target=_blank, window.open). The browser
   * shows its window for it, which puts the browser in front of the app,
   * and the extension cannot stop that. If the person was here a moment
   * ago, come back to the front; if they were in another app, leave them
   * there.
   */
  private onPopupOpened(): void {
    const now = Date.now();
    if (this.host.isAppFocused()) this.reclaimUntil = now + RECLAIM_FOCUS_MS;
    else if (now - this.lastBlurAt < RECLAIM_FOCUS_MS) this.reclaimFocus();
  }

  // ---- <input type=file> -------------------------------------------------

  /**
   * A page in the tab on screen asked for a file. The extension holds the
   * browser's own dialog back, since it would open in a browser window the
   * person is not looking at; the app shows one instead and hands the
   * chosen paths to the extension. No files = cancelled.
   */
  private async onFileChooser(msg: ExtensionMessage): Promise<void> {
    let files: string[] = [];
    if (!this.fileDialogOpen) {
      this.fileDialogOpen = true;
      try {
        files = await this.host.pickFiles(msg.multiple === true);
      } catch (err) {
        this.log(`[browser] file dialog failed: ${err}`);
      } finally {
        this.fileDialogOpen = false;
      }
    }
    this.toExtension({ type: "fileChooser", tabId: msg.tabId, files });
  }

  /** Drop every connection (the app is quitting). */
  close(): void {
    for (const client of this.wss.clients) client.terminate();
    this.wss.close();
  }
}
