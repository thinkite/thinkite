import { t } from "@lingui/core/macro";
import {
  type BrowserStatus,
  type BrowserViewer,
  type PageDialog,
  pushStreamConfig,
  type SelectOffer,
  type StreamConfig,
  sendToBrowser,
} from "../../../lib/browser";

// The picture of the tab on screen and the way back for mouse and keys,
// kept out of React: frames arrive up to 60 times a second, and the input
// rules below depend on exact event order and focus. Moved from the
// screencast-spike repository (electron/index.html), where each rule was
// found the hard way; the ones marked KEEP break real use when changed.
//
// Also drawn here, over the picture, is the page UI a stream cannot show:
// JS dialogs and the option list of a `<select>`.

const IS_MAC =
  typeof navigator !== "undefined" &&
  navigator.platform.toUpperCase().includes("MAC");

const MAC_EDIT_COMMANDS: Record<string, string> = {
  a: "selectAll",
  c: "copy",
  x: "cut",
  z: "undo",
};

interface Packet {
  meta: {
    tabId?: number;
    deviceWidth?: number;
    deviceHeight?: number;
    offsetTop?: number;
  };
  image: Uint8Array<ArrayBuffer>;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  parent: HTMLElement,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  parent.append(node);
  return node;
}

function modifiersMask(e: MouseEvent | KeyboardEvent): number {
  let m = 0;
  if (e.altKey) m |= 1;
  if (e.ctrlKey) m |= 2;
  if (e.metaKey) m |= 4;
  if (e.shiftKey) m |= 8;
  return m;
}

const buttonName = (b: number) =>
  b === 0 ? "left" : b === 1 ? "middle" : b === 2 ? "right" : "none";

/** A key the page gets as a key event; plain printable ones go as text. */
function isPlainPrintable(e: KeyboardEvent): boolean {
  return (
    e.key.length === 1 && !(e.ctrlKey || e.metaKey || e.altKey) && e.key !== " "
  );
}

const composing = (e: KeyboardEvent) =>
  e.isComposing || e.keyCode === 229 || e.key === "Process";

export class StreamStage implements BrowserViewer {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly imeProxy: HTMLTextAreaElement;
  private readonly dialogLayer: HTMLDivElement;
  private readonly dialogOrigin: HTMLDivElement;
  private readonly dialogMessage: HTMLDivElement;
  private readonly dialogInput: HTMLInputElement;
  private readonly dialogOk: HTMLButtonElement;
  private readonly dialogCancel: HTMLButtonElement;
  private readonly selectBackdrop: HTMLDivElement;
  private readonly selectMenu: HTMLDivElement;
  private readonly abort = new AbortController();
  private readonly resizes: ResizeObserver;
  private resizeDebounce: ReturnType<typeof setTimeout> | undefined;

  private status: BrowserStatus | null = null;
  private activeTabId: number | null = null;
  /** The tab whose picture is on the canvas: for a moment after a switch
   *  still the one before. */
  private shownTabId: number | null = null;
  /** The page's viewport, CSS px, as the last frame reported it. */
  private viewport = { width: 1280, height: 800, offsetTop: 0 };
  /** Where the picture sits in the stage (letterboxed), CSS px. */
  private drawRect = { x: 0, y: 0, w: 1280, h: 800 };
  private decoding = false;
  private pendingPacket: Packet | null = null;
  private isComposing = false;
  private justCommittedComposition = false;
  private mouseButtons = 0;
  private lastMoveSent = 0;
  private shownDialog: { key: string; type: string; answered: boolean } | null =
    null;
  private openSelect: {
    id: number;
    options: SelectOffer["options"];
    current: number;
  } | null = null;
  // The key that answered a dialog or closed a list is released after the
  // keyboard is back on the page. That release belongs to the overlay, not
  // to the page.
  private overlayKey: string | null = null;

  constructor(private readonly root: HTMLElement) {
    this.canvas = el("canvas", "browser-stage-canvas", root);
    const ctx = this.canvas.getContext("2d");
    if (ctx === null) throw new Error("no 2d canvas");
    this.ctx = ctx;

    // Every key and all text goes through this off-screen field, so the
    // system's input methods work as in any text box.
    this.imeProxy = el("textarea", "browser-stage-ime", root);
    this.imeProxy.autocomplete = "off";
    this.imeProxy.autocapitalize = "off";
    this.imeProxy.spellcheck = false;
    this.imeProxy.setAttribute("autocorrect", "off");
    this.imeProxy.setAttribute("aria-label", t`Page keyboard input`);

    this.dialogLayer = el("div", "browser-dialog-layer", root);
    this.dialogLayer.hidden = true;
    const card = el("div", "browser-dialog", this.dialogLayer);
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");
    this.dialogOrigin = el("div", "browser-dialog-origin", card);
    this.dialogMessage = el("div", "browser-dialog-message", card);
    this.dialogInput = el("input", "browser-dialog-input", card);
    this.dialogInput.type = "text";
    this.dialogInput.autocomplete = "off";
    this.dialogInput.spellcheck = false;
    const actions = el("div", "browser-dialog-actions", card);
    this.dialogCancel = el("button", "browser-dialog-button", actions);
    this.dialogOk = el(
      "button",
      "browser-dialog-button browser-dialog-primary",
      actions,
    );

    this.selectBackdrop = el("div", "browser-select-backdrop", root);
    this.selectBackdrop.hidden = true;
    this.selectMenu = el("div", "browser-select-menu", root);
    this.selectMenu.hidden = true;
    this.selectMenu.tabIndex = -1;
    this.selectMenu.setAttribute("role", "listbox");

    this.listen();
    this.resizes = new ResizeObserver(() => {
      clearTimeout(this.resizeDebounce);
      this.resizeDebounce = setTimeout(() => {
        // A hidden panel has no size: the tabs keep the last one.
        if (this.root.getBoundingClientRect().width > 0) pushStreamConfig(this);
      }, 150);
    });
    this.resizes.observe(root);
  }

  destroy(): void {
    this.abort.abort();
    this.resizes.disconnect();
    clearTimeout(this.resizeDebounce);
    this.closeSelectMenu(null);
    this.root.replaceChildren();
  }

  private get attached(): boolean {
    return this.activeTabId !== null;
  }

  // ---- BrowserViewer -----------------------------------------------------

  config(): StreamConfig {
    const rect = this.root.getBoundingClientRect();
    return {
      maxWidth: Math.max(320, Math.round(rect.width)),
      maxHeight: Math.max(240, Math.round(rect.height)),
      dpr: Math.min(2, window.devicePixelRatio || 1),
    };
  }

  /** The extension's tab list changed (or the link went down). */
  setStatus(status: BrowserStatus): void {
    this.status = status;
    if (status.activeTabId !== this.activeTabId) {
      this.activeTabId = status.activeTabId;
      this.pendingPacket = null;
      this.closeSelectMenu();
      // Nothing to show: don't leave the last tab's picture behind.
      if (this.activeTabId === null)
        this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }
    this.renderDialog(status.dialog);
  }

  frame(buffer: ArrayBuffer): void {
    let packet: Packet;
    try {
      const headerLength = new DataView(buffer).getUint32(0, false);
      packet = {
        meta: JSON.parse(
          new TextDecoder().decode(new Uint8Array(buffer, 4, headerLength)),
        ),
        image: new Uint8Array(buffer, 4 + headerLength),
      };
    } catch {
      return;
    }
    // A late frame from the tab just switched away from.
    if (this.isStale(packet)) return;
    if (this.decoding) {
      // Decode one at a time; of the frames that arrive meanwhile only the
      // newest matters.
      this.pendingPacket = packet;
      return;
    }
    void this.draw(packet);
  }

  private isStale({ meta }: Packet): boolean {
    return meta.tabId !== undefined && meta.tabId !== this.activeTabId;
  }

  private async draw(packet: Packet): Promise<void> {
    this.decoding = true;
    try {
      const { meta } = packet;
      const bitmap = await createImageBitmap(
        new Blob([packet.image], { type: "image/jpeg" }),
      );
      const rect = this.root.getBoundingClientRect();
      if (this.isStale(packet) || rect.width === 0) {
        bitmap.close();
        return;
      }
      this.viewport = {
        width: meta.deviceWidth || bitmap.width,
        height: meta.deviceHeight || bitmap.height,
        offsetTop: meta.offsetTop || 0,
      };
      const dpr = window.devicePixelRatio || 1;
      const cw = Math.max(1, Math.round(rect.width * dpr));
      const ch = Math.max(1, Math.round(rect.height * dpr));
      if (this.canvas.width !== cw || this.canvas.height !== ch) {
        this.canvas.width = cw;
        this.canvas.height = ch;
      }
      const scale = Math.min(
        rect.width / this.viewport.width,
        rect.height / this.viewport.height,
      );
      const w = this.viewport.width * scale;
      const h = this.viewport.height * scale;
      this.drawRect = {
        x: (rect.width - w) / 2,
        y: (rect.height - h) / 2,
        w,
        h,
      };
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      this.ctx.clearRect(0, 0, rect.width, rect.height);
      this.ctx.drawImage(bitmap, this.drawRect.x, this.drawRect.y, w, h);
      bitmap.close();
      this.shownTabId = this.activeTabId;
    } catch {
      // a frame that does not decode is skipped
    } finally {
      this.decoding = false;
      const next = this.pendingPacket;
      this.pendingPacket = null;
      if (next !== null) void this.draw(next);
    }
  }

  // ---- JS dialogs --------------------------------------------------------

  private renderDialog(dialog: PageDialog | null): void {
    const key = dialog ? JSON.stringify([this.activeTabId, dialog]) : "";
    if (key === (this.shownDialog?.key ?? "")) return;
    const hadFocus = this.dialogLayer.contains(document.activeElement);
    this.shownDialog = dialog
      ? { key, type: dialog.type, answered: false }
      : null;
    this.dialogLayer.hidden = !dialog;
    if (!dialog) {
      if (hadFocus) this.imeProxy.focus({ preventScroll: true });
      return;
    }
    let host = "";
    try {
      const url = this.status?.tabs.find((t) => t.tabId === this.activeTabId);
      host = new URL(url?.url ?? "").host;
    } catch {
      // a page without a web address
    }
    const leaving = dialog.type === "beforeunload";
    this.dialogOrigin.textContent = leaving
      ? t`Leave this page?`
      : t`${host || t`This page`} says`;
    this.dialogMessage.textContent = leaving
      ? dialog.message || t`Changes you made may not be saved.`
      : dialog.message;
    this.dialogInput.hidden = dialog.type !== "prompt";
    this.dialogInput.value = dialog.defaultPrompt;
    this.dialogCancel.hidden = dialog.type === "alert";
    this.dialogCancel.textContent = leaving ? t`Stay` : t`Cancel`;
    this.dialogOk.textContent = leaving ? t`Leave` : t`OK`;
    if (dialog.type === "prompt") {
      this.dialogInput.focus({ preventScroll: true });
      this.dialogInput.select();
    } else {
      this.dialogOk.focus({ preventScroll: true });
    }
  }

  private answerDialog(accept: boolean): void {
    if (!this.shownDialog || this.shownDialog.answered) return;
    this.shownDialog.answered = true;
    sendToBrowser({
      type: "dialog",
      accept,
      ...(this.shownDialog.type === "prompt" && accept
        ? { promptText: this.dialogInput.value }
        : {}),
    });
  }

  // ---- <select> lists ----------------------------------------------------

  select(offer: SelectOffer): void {
    if (offer.tabId !== this.activeTabId || !Array.isArray(offer.options)) {
      sendToBrowser({ type: "select", id: offer.id, index: null });
      return;
    }
    this.closeSelectMenu();
    this.openSelect = {
      id: offer.id,
      options: offer.options,
      current: offer.selectedIndex,
    };
    const menu = this.selectMenu;
    menu.textContent = "";
    let group = "";
    offer.options.forEach((option, index) => {
      if (option.group !== group) {
        group = option.group;
        if (group) el("div", "browser-select-group", menu).textContent = group;
      }
      const item = el("div", "browser-select-option", menu);
      item.dataset.index = String(index);
      item.setAttribute("role", "option");
      item.classList.toggle("is-disabled", Boolean(option.disabled));
      item.classList.toggle("is-selected", index === offer.selectedIndex);
      item.textContent = option.label || " ";
    });

    // Under the select when it fits there, else above it.
    const stage = this.root.getBoundingClientRect();
    const sx = this.drawRect.w / this.viewport.width;
    const sy = this.drawRect.h / this.viewport.height;
    const left = this.drawRect.x + offer.x * sx;
    const top = this.drawRect.y + (offer.y + this.viewport.offsetTop) * sy;
    const bottom = top + offer.height * sy;
    this.selectBackdrop.hidden = false;
    menu.hidden = false;
    menu.style.maxHeight = "";
    menu.style.minWidth = `${Math.max(80, Math.round(offer.width * sx))}px`;
    const wanted = menu.offsetHeight;
    const spaceBelow = stage.height - bottom - 8;
    const spaceAbove = top - 8;
    const below = wanted <= spaceBelow || spaceBelow >= spaceAbove;
    const height = Math.min(
      wanted,
      Math.max(60, below ? spaceBelow : spaceAbove),
    );
    menu.style.maxHeight = `${height}px`;
    menu.style.top = `${Math.round(below ? bottom + 2 : top - height - 2)}px`;
    menu.style.left = `${Math.round(Math.max(4, Math.min(left, stage.width - menu.offsetWidth - 4)))}px`;
    this.markCurrentOption();
    menu.focus({ preventScroll: true });
  }

  selectClosed(id: number): void {
    if (this.openSelect?.id === id) this.closeSelectMenu();
  }

  private options(): HTMLElement[] {
    return Array.from(
      this.selectMenu.querySelectorAll<HTMLElement>(".browser-select-option"),
    );
  }

  private markCurrentOption(): void {
    for (const item of this.options()) {
      const current = Number(item.dataset.index) === this.openSelect?.current;
      item.classList.toggle("is-current", current);
      if (current) item.scrollIntoView({ block: "nearest" });
    }
  }

  /** `index`: the option to choose, null to cancel, undefined when the
   *  extension already closed its side. */
  private closeSelectMenu(index?: number | null): void {
    if (!this.openSelect) return;
    const { id, options } = this.openSelect;
    const hadFocus = document.activeElement === this.selectMenu;
    this.openSelect = null;
    this.selectMenu.hidden = true;
    this.selectBackdrop.hidden = true;
    if (index !== undefined) {
      const chosen =
        index !== null &&
        Number.isInteger(index) &&
        options[index] &&
        !options[index].disabled
          ? index
          : null;
      sendToBrowser({ type: "select", id, index: chosen });
    }
    if (this.attached && hadFocus) this.imeProxy.focus({ preventScroll: true });
  }

  private moveCurrentOption(step: number): void {
    if (!this.openSelect) return;
    const { options } = this.openSelect;
    let index = this.openSelect.current;
    for (let i = 0; i < options.length; i++) {
      index += step;
      if (index < 0 || index >= options.length) return;
      if (!options[index].disabled) break;
    }
    if (options[index].disabled) return;
    this.openSelect.current = index;
    this.markCurrentOption();
  }

  // ---- Mouse and keys ----------------------------------------------------

  /** A pointer position in the page's CSS px; outside the picture, its
   *  nearest edge. */
  private nearestPoint(e: MouseEvent): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    const clamp = (value: number, max: number) =>
      Math.max(0, Math.min(value, max));
    const lx = clamp(e.clientX - rect.left - this.drawRect.x, this.drawRect.w);
    const ly = clamp(e.clientY - rect.top - this.drawRect.y, this.drawRect.h);
    return {
      x: Math.round((lx / this.drawRect.w) * this.viewport.width),
      y: Math.round(
        (ly / this.drawRect.h) * this.viewport.height - this.viewport.offsetTop,
      ),
    };
  }

  /** The same, or null outside the picture. */
  private mapPoint(e: MouseEvent): { x: number; y: number } | null {
    const rect = this.canvas.getBoundingClientRect();
    const lx = e.clientX - rect.left - this.drawRect.x;
    const ly = e.clientY - rect.top - this.drawRect.y;
    const isInside =
      lx >= 0 && ly >= 0 && lx <= this.drawRect.w && ly <= this.drawRect.h;
    return isInside ? this.nearestPoint(e) : null;
  }

  private listen(): void {
    const signal = this.abort.signal;
    const { canvas, imeProxy, dialogLayer, selectMenu } = this;

    window.addEventListener(
      "keyup",
      (e) => {
        if (e.code !== this.overlayKey) return;
        this.overlayKey = null;
        e.stopPropagation();
      },
      { capture: true, signal },
    );

    this.dialogOk.addEventListener("click", () => this.answerDialog(true), {
      signal,
    });
    this.dialogCancel.addEventListener(
      "click",
      () => this.answerDialog(false),
      { signal },
    );
    dialogLayer.addEventListener(
      "keydown",
      (e) => {
        if (composing(e)) return;
        if (e.key === "Escape") {
          e.preventDefault();
          this.overlayKey = e.code;
          this.answerDialog(false);
        } else if (e.key === "Enter" && e.target !== this.dialogCancel) {
          e.preventDefault();
          this.overlayKey = e.code;
          this.answerDialog(true);
        }
      },
      { signal },
    );
    // Keep the keyboard in the dialog while it is open.
    dialogLayer.addEventListener(
      "mousedown",
      (e) => {
        if (!(e.target as HTMLElement).closest("input, button"))
          e.preventDefault();
      },
      { signal },
    );

    selectMenu.addEventListener(
      "keydown",
      (e) => {
        if (!this.openSelect) return;
        e.preventDefault();
        this.overlayKey = e.code;
        if (e.key === "ArrowDown") this.moveCurrentOption(1);
        else if (e.key === "ArrowUp") this.moveCurrentOption(-1);
        else if (e.key === "Enter" || e.key === " ")
          this.closeSelectMenu(this.openSelect.current);
        else if (e.key === "Escape" || e.key === "Tab")
          this.closeSelectMenu(null);
      },
      { signal },
    );
    selectMenu.addEventListener(
      "mousemove",
      (e) => {
        const item = (e.target as HTMLElement).closest<HTMLElement>(
          ".browser-select-option",
        );
        if (!this.openSelect || !item) return;
        if (item.classList.contains("is-disabled")) return;
        const index = Number(item.dataset.index);
        if (index === this.openSelect.current) return;
        this.openSelect.current = index;
        for (const other of this.options())
          other.classList.toggle("is-current", other === item);
      },
      { signal },
    );
    selectMenu.addEventListener("mousedown", (e) => e.preventDefault(), {
      signal,
    });
    selectMenu.addEventListener(
      "click",
      (e) => {
        const item = (e.target as HTMLElement).closest<HTMLElement>(
          ".browser-select-option",
        );
        if (item && !item.classList.contains("is-disabled"))
          this.closeSelectMenu(Number(item.dataset.index));
      },
      { signal },
    );
    // Like the native list: a press anywhere else only closes it.
    this.selectBackdrop.addEventListener(
      "mousedown",
      (e) => {
        e.preventDefault();
        this.closeSelectMenu(null);
      },
      { signal },
    );
    selectMenu.addEventListener("blur", () => this.closeSelectMenu(null), {
      signal,
    });

    canvas.addEventListener("contextmenu", (e) => e.preventDefault(), {
      signal,
    });
    canvas.addEventListener(
      "mousedown",
      (e) => {
        if (!this.attached) return;
        e.preventDefault();
        // Aimed at a page that is no longer the one on screen.
        if (this.shownTabId !== this.activeTabId) return;
        // The proxy sits under the pointer so the input method's candidate
        // window opens near where the person is typing.
        imeProxy.style.left = `${Math.round(e.clientX)}px`;
        imeProxy.style.top = `${Math.round(e.clientY)}px`;
        imeProxy.focus({ preventScroll: true });
        const pt = this.mapPoint(e);
        if (!pt) return;
        this.mouseButtons = e.buttons;
        sendToBrowser({
          type: "mouse",
          eventType: "mousePressed",
          ...pt,
          button: buttonName(e.button),
          buttons: e.buttons,
          clickCount: e.detail || 1,
          modifiers: modifiersMask(e),
        });
      },
      { signal },
    );
    window.addEventListener(
      "mouseup",
      (e) => {
        if (!this.attached || this.mouseButtons === 0) return;
        this.mouseButtons = e.buttons;
        sendToBrowser({
          type: "mouse",
          eventType: "mouseReleased",
          // Let go outside the picture is still let go.
          ...this.nearestPoint(e),
          button: buttonName(e.button),
          buttons: e.buttons,
          clickCount: e.detail || 1,
          modifiers: modifiersMask(e),
        });
      },
      { signal },
    );
    canvas.addEventListener(
      "mousemove",
      (e) => {
        if (!this.attached) return;
        const now = performance.now();
        if (this.mouseButtons === 0 && now - this.lastMoveSent < 16) return;
        this.lastMoveSent = now;
        const pt = this.mapPoint(e);
        if (!pt) return;
        sendToBrowser({
          type: "mouse",
          eventType: "mouseMoved",
          ...pt,
          // KEEP: a move with the left button held must name it, or the
          // page never starts a text selection.
          button:
            e.buttons & 1
              ? "left"
              : e.buttons & 2
                ? "right"
                : e.buttons & 4
                  ? "middle"
                  : "none",
          buttons: e.buttons,
          modifiers: modifiersMask(e),
        });
      },
      { signal },
    );
    canvas.addEventListener(
      "wheel",
      (e) => {
        if (!this.attached) return;
        e.preventDefault();
        const pt = this.mapPoint(e);
        if (!pt) return;
        const mult = e.deltaMode === 1 ? 16 : 1;
        sendToBrowser({
          type: "mouse",
          eventType: "mouseWheel",
          ...pt,
          deltaX: Math.round(e.deltaX * mult),
          deltaY: Math.round(e.deltaY * mult),
          modifiers: modifiersMask(e),
        });
      },
      { passive: false, signal },
    );

    // KEEP: all printable text (English, an input method's output, its
    // English mode, emoji, paste) reaches the page as inserted text, from
    // `compositionend` and `input`; never from key events.
    imeProxy.addEventListener(
      "compositionstart",
      () => {
        this.isComposing = true;
        this.justCommittedComposition = false;
      },
      { signal },
    );
    imeProxy.addEventListener(
      "compositionend",
      (e) => {
        this.isComposing = false;
        this.justCommittedComposition = true;
        const text = e.data || imeProxy.value;
        imeProxy.value = "";
        if (this.attached && text) sendToBrowser({ type: "insertText", text });
        // The `input` event of this same commit must not send it again.
        queueMicrotask(() => {
          this.justCommittedComposition = false;
        });
      },
      { signal },
    );
    imeProxy.addEventListener(
      "input",
      (e) => {
        const event = e as InputEvent;
        if (!this.attached) {
          imeProxy.value = "";
          return;
        }
        if (this.isComposing || event.isComposing) return;
        if (this.justCommittedComposition) {
          imeProxy.value = "";
          return;
        }
        const text =
          imeProxy.value || (typeof event.data === "string" ? event.data : "");
        imeProxy.value = "";
        if (text) sendToBrowser({ type: "insertText", text });
      },
      { signal },
    );
    imeProxy.addEventListener(
      "paste",
      (e) => {
        if (!this.attached) return;
        e.preventDefault();
        const text = e.clipboardData?.getData("text/plain");
        if (text) sendToBrowser({ type: "insertText", text });
        imeProxy.value = "";
      },
      { signal },
    );
    imeProxy.addEventListener(
      "keydown",
      (e) => {
        if (!this.attached || composing(e)) return;
        const lower = e.key.toLowerCase();
        // Paste arrives as the `paste` event above.
        if ((IS_MAC ? e.metaKey : e.ctrlKey) && lower === "v") return;
        // KEEP: no preventDefault on a plain printable key. macOS input
        // methods need the default keydown to start a composition or to
        // fire the field's `input`.
        if (isPlainPrintable(e)) return;
        e.preventDefault();
        // Stays in the page: the app's own shortcuts are for the app.
        e.stopPropagation();

        const shortcut = e.ctrlKey || e.metaKey || e.altKey;
        let commands: string[] | undefined;
        if (IS_MAC && e.metaKey && !e.ctrlKey && !e.altKey) {
          if (lower === "z" && e.shiftKey) commands = ["redo"];
          else if (MAC_EDIT_COMMANDS[lower])
            commands = [MAC_EDIT_COMMANDS[lower]];
        }
        // KEEP: Enter and Space carry their text on a `keyDown`; a
        // `rawKeyDown` would not insert it.
        const text =
          e.key === "Enter" && !shortcut
            ? "\r"
            : e.key === " " && !shortcut
              ? " "
              : undefined;
        sendToBrowser({
          type: "key",
          eventType: text !== undefined ? "keyDown" : "rawKeyDown",
          key: e.key,
          code: e.code,
          keyCode: e.keyCode,
          modifiers: modifiersMask(e),
          ...(text !== undefined ? { text } : {}),
          ...(commands ? { commands } : {}),
        });
      },
      { signal },
    );
    imeProxy.addEventListener(
      "keyup",
      (e) => {
        if (!this.attached || composing(e) || isPlainPrintable(e)) return;
        sendToBrowser({
          type: "key",
          eventType: "keyUp",
          key: e.key,
          code: e.code,
          keyCode: e.keyCode,
          modifiers: modifiersMask(e),
        });
      },
      { signal },
    );
  }
}
