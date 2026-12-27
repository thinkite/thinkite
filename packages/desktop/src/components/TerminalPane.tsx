import { isPtyNotFoundError } from "@thinkite/oc-client";
import { FitAddon } from "@xterm/addon-fit";
import { UnicodeGraphemesAddon } from "@xterm/addon-unicode-graphemes";
import type { ITheme } from "@xterm/xterm";
import { Terminal as XTerm } from "@xterm/xterm";
import { useEffect, useLayoutEffect, useRef } from "react";
import "@xterm/xterm/css/xterm.css";

// System-scheme-following themes (the rest of the app follows via astryx's
// CSS `light-dark()` tokens; the terminal needs JS palettes). Swapping
// `term.options.theme` at runtime also drives xterm's colorSchemeQuery
// extension (on by default): it re-derives dark/light from theme luminance
// and notifies programs that enabled mode 2031 (claude's TUI does) with
// `CSI ?997;n` — so a running TUI re-skins itself live.
// Dark keeps xterm's stock ANSI palette (tuned for dark backgrounds); light
// needs a full ANSI set or default yellow/white output is unreadable
// (VS Code Light+ terminal palette).
const DARK_THEME: ITheme = { background: "#000000" };
const LIGHT_THEME: ITheme = {
  background: "#ffffff",
  foreground: "#333333",
  cursor: "#333333",
  selectionBackground: "#b4d5fe",
  black: "#000000",
  red: "#cd3131",
  green: "#00bc00",
  yellow: "#949800",
  blue: "#0451a5",
  magenta: "#bc05bc",
  cyan: "#0598bc",
  white: "#555555",
  brightBlack: "#666666",
  brightRed: "#cd3131",
  brightGreen: "#14ce14",
  brightYellow: "#b5ba00",
  brightBlue: "#0451a5",
  brightMagenta: "#bc05bc",
  brightCyan: "#0598bc",
  brightWhite: "#a5a5a5",
};

// One terminal of Thinkite's own server, over a WebSocket. Binary frames are
// output, and keystrokes in the other direction. Text frames are JSON: the
// server tells `{type: "state", size, controls}` and `{type: "exited"}`, and
// we tell the size of our grid. After connecting, and whenever we fell too
// far behind, the output starts with a reset and draws everything again.
//
// Several windows can watch a terminal, and the last to connect types. The
// others show it at that one's size, and take over when they are used.

type News =
  | {
      type: "state";
      size: { cols: number; rows: number };
      controls: boolean;
    }
  | { type: "exited" };

/** Close code: there is no such terminal (any more). */
const GONE = 4404;

export function TerminalPane({
  start,
  address,
  onExit,
}: {
  /** The terminal's ID on the server; starts its shell at this size. */
  start: (size: { cols: number; rows: number }) => Promise<string>;
  /** Where to connect to it, good for one connection. */
  address: (id: string) => Promise<string>;
  /** The shell exited; the pane stops re-attaching. */
  onExit: () => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const latest = useRef({ start, address, onExit });
  useLayoutEffect(() => {
    latest.current = { start, address, onExit };
  });

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const scheme = matchMedia("(prefers-color-scheme: dark)");
    const term = new XTerm({
      allowProposedApi: true, // required by unicode-graphemes
      fontFamily: "Menlo, monospace",
      fontSize: 13,
      cursorBlink: true,
      scrollback: 5000,
      theme: scheme.matches ? DARK_THEME : LIGHT_THEME,
    });
    const applyScheme = () => {
      const theme = scheme.matches ? DARK_THEME : LIGHT_THEME;
      term.options.theme = theme;
      // The host div shows through around the cell grid (padding, partial
      // rows) — keep it in lockstep with the terminal background.
      host.style.backgroundColor = theme.background ?? "#000000";
    };
    applyScheme();
    scheme.addEventListener("change", applyScheme);
    term.loadAddon(new UnicodeGraphemesAddon());
    try {
      const versions = term.unicode.versions ?? [];
      const graphemes =
        versions.find((v) => /graph|1[5-9]/.test(String(v))) ?? versions.at(-1);
      if (graphemes) term.unicode.activeVersion = graphemes;
    } catch {
      // width falls back to xterm defaults
    }
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);

    let ws: WebSocket | null = null;
    let disposed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let controls = true;

    const encoder = new TextEncoder();

    const visible = () => host.clientWidth >= 80 && host.clientHeight >= 40;
    const fitNow = () => {
      try {
        if (visible()) fit.fit();
      } catch {
        // not measurable (hidden again); the observer fits it later
      }
    };
    const send = (data: string | Uint8Array<ArrayBuffer>) => {
      if (ws?.readyState === WebSocket.OPEN) ws.send(data);
    };
    const sendSize = () => {
      if (controls) send(JSON.stringify({ cols: term.cols, rows: term.rows }));
    };

    const reconnect = (id: string) => {
      clearTimeout(retry);
      retry = setTimeout(connect, 800, id);
    };
    const connect = async (id: string) => {
      if (disposed) return;
      let url: string;
      try {
        url = await latest.current.address(id);
      } catch (error) {
        if (disposed) return;
        if (isPtyNotFoundError(error)) return latest.current.onExit();
        reconnect(id);
        return;
      }
      if (disposed) return;
      const socket = new WebSocket(url);
      ws = socket;
      let exited = false;
      socket.binaryType = "arraybuffer";
      socket.onopen = () => {
        controls = true;
        fitNow();
        sendSize();
      };
      socket.onmessage = (ev: MessageEvent<string | ArrayBuffer>) => {
        if (ws !== socket) return;
        if (typeof ev.data !== "string") {
          term.write(new Uint8Array(ev.data));
          return;
        }
        const news = JSON.parse(ev.data) as News;
        if (news.type === "exited") {
          exited = true;
          return;
        }
        const had = controls;
        controls = news.controls;
        if (!controls) term.resize(news.size.cols, news.size.rows);
        else if (!had) {
          fitNow();
          sendSize();
        }
      };
      socket.onclose = (ev) => {
        if (disposed || ws !== socket) return;
        if (exited || ev.code === GONE) return latest.current.onExit();
        // Otherwise the server still has it; re-attach shortly.
        reconnect(id);
      };
      takeOver = () => {
        if (controls) return;
        controls = true;
        void connect(id).then(() => socket.close());
      };
    };
    let takeOver = () => {};
    const onUse = () => takeOver();
    // Below a smaller grid, a click would miss xterm.
    const onClick = () => {
      takeOver();
      term.focus();
    };
    host.addEventListener("focusin", onUse);
    host.addEventListener("keydown", onUse);
    host.addEventListener("click", onClick);

    // The route mounts this component only once its panel has been OPENED
    // (t3code's drawer pattern) — that structural gate is the lazy attach:
    // an unopened terminal never connects, so no shell spawns and no prompt
    // renders at a wrong hidden-measure width. By mount time the host is
    // laid out; the only remaining gate is fonts (WKWebView measures cell
    // size wrong before they load).
    document.fonts.ready.finally(() => {
      if (disposed) return;
      fitNow();
      latest.current
        .start({ cols: term.cols, rows: term.rows })
        .then(connect, (e: unknown) => {
          if (disposed) return;
          const why = e instanceof Error ? e.message : String(e);
          term.write(`Couldn't open a terminal: ${why}`);
        });
    });

    term.onData((d) => {
      // Keystrokes AND xterm's own query auto-answers (DA1 etc) — while
      // attached, this side answers; detached, the server does.
      send(encoder.encode(d));
    });
    term.onResize(sendSize);

    // Debounced (trailing) refit: a panel drag fires the observer per frame,
    // and fitting every frame means a pty resize + SIGWINCH + zle prompt
    // redraw per frame — one drag gesture stacked dozens of stale prompt
    // lines (each with zsh's reverse-video % partial-line mark). Settle
    // first, then resize ONCE, and only when the cell grid actually changed
    // (height deltas within the same row count are free).
    let fitTimer: ReturnType<typeof setTimeout> | undefined;
    const refit = () => {
      // Another window's size counts while it types.
      if (disposed || !visible() || !controls) return;
      try {
        const dims = fit.proposeDimensions();
        if (dims && (dims.cols !== term.cols || dims.rows !== term.rows)) {
          fit.fit();
        }
      } catch {
        // host hidden
      }
    };
    const ro = new ResizeObserver(() => {
      // Skip while effectively invisible (panel closed after first open —
      // we stay mounted to keep the buffer) — fitting then would clamp cols
      // to ~2 and reflow the scrollback into confetti; fires again on reopen.
      if (!visible()) return;
      clearTimeout(fitTimer);
      fitTimer = setTimeout(refit, 150);
    });
    ro.observe(host);

    return () => {
      disposed = true;
      clearTimeout(retry);
      clearTimeout(fitTimer);
      ro.disconnect();
      scheme.removeEventListener("change", applyScheme);
      host.removeEventListener("focusin", onUse);
      host.removeEventListener("keydown", onUse);
      host.removeEventListener("click", onClick);
      ws?.close();
      term.dispose();
    };
  }, []);

  return <div ref={hostRef} className="h-full w-full" />;
}
