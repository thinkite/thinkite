// The browser tools as the server sees them: `thinkite_browser_<name>`, called
// in Code Mode as `tools.thinkite.browser_<name>(…)`. One small tool per
// action, on the tabs of the user's own browser that Thinkite holds
// (./agent-browser.ts).
//
// Rules the definitions follow:
// - The first line of a description stands on its own in at most 120
//   characters: Code Mode's catalog shows nothing else (plain.test.ts).
// - An element is named by `ref` (from the latest snapshot) or, failing
//   that, `selector`.
// - A tool that changes the page answers with what changed (a diff against
//   the last snapshot, or a snapshot of the new page after a navigation),
//   never with the whole page.
// - The table is the same whether or not a browser is connected: the server
//   compares a session's tools turn to turn. A call with no browser says so.

import type { Locator, Page } from "playwright-core";
import type { AgentTool } from "../../thinkite/mcp-connection.ts";
import type { AgentBrowser, Handler, SnapshotRequest } from "./agent-browser";
import { DEFAULT_MAX_LINES, MAX_MAX_LINES } from "./snapshot";

/** The longest a navigation waits for the page to go quiet before its
 *  snapshot. */
const NAVIGATE_SETTLE_MS = 4000;
/** The same, after a click / fill / type / press / select. */
const ACTION_SETTLE_MS = 1500;
const DIFF_LINES = 40;
const DEFAULT_WAIT_MS = 10_000;
const MAX_WAIT_MS = 30_000;
/** browser_type: the longest text, the longest pause between keys, and the
 *  longest the pauses may add up to (a call is abandoned after 45 s). */
const MAX_TYPE_CHARS = 2000;
const MAX_KEY_DELAY_MS = 200;
const TYPE_BUDGET_MS = 20_000;

const TAB = {
  type: "string",
  description:
    'Tab id such as "t2": from browser_tabs, or the first line of any result.',
};
const REF = {
  type: "string",
  description:
    'Element ref from the latest snapshot of the tab, e.g. "e12" (after a navigation refs look like "f1e12").',
};
const SELECTOR = {
  type: "string",
  description:
    "CSS or Playwright selector, for when there is no ref. It has to match exactly one element.",
};

type Args = Record<string, unknown>;
type Definition = Omit<AgentTool, "call">;

const DEFINITIONS: Definition[] = [
  {
    name: "browser_tabs",
    description:
      "List, open or close tabs of the user's own signed-in browser. A tab marked \"the user's\" is theirs.\n" +
      "The user watches these tabs in Thinkite's browser panel and can use them at the same time. " +
      "`list` shows every tab Thinkite holds. `new` opens a tab (at `url` if given) and returns its id. " +
      "`close` closes a tab you opened; close yours when you are done. Work in a tab that is the user's or another session's only when asked to.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "new", "close"],
          description: "Default: list.",
        },
        url: { type: "string", description: "new: the address to open." },
        tab: { type: "string", description: "close: the tab id." },
      },
    },
  },
  {
    name: "browser_navigate",
    description:
      "Open a URL in a tab (a new tab when `tab` is left out), or go back / forward / reload. Returns a page snapshot.\n" +
      "The result starts with `tab: <id>`: pass that id to the other tools. The snapshot is taken once the page has gone quiet; `snapshot: false` leaves it out. Only http(s) addresses.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "The address to open." },
        tab: {
          ...TAB,
          description: "Tab to use. Leave out to open a new tab.",
        },
        action: {
          type: "string",
          enum: ["back", "forward", "reload"],
          description:
            "Instead of `url`: move in the tab's history, or reload it.",
        },
        snapshot: { type: "boolean", description: "Default true." },
      },
    },
  },
  {
    name: "browser_snapshot",
    description:
      'Read a tab as a compact outline with element refs, e.g. `- button "Save" [ref=e12]`, for the other tools.\n' +
      `At most ${DEFAULT_MAX_LINES} lines, headings and controls first; the last line says what was left out. A ref lasts until its part of the page is rebuilt: when one no longer matches, take a new snapshot. Reading never changes the page.`,
    inputSchema: {
      type: "object",
      properties: {
        tab: TAB,
        find: {
          type: "string",
          description: "Only lines containing this text, or matching /regex/.",
        },
        context: {
          type: "number",
          description: "With find: lines to show around each match. Default 0.",
        },
        within: {
          type: "string",
          description: "Only this part of the page: a ref or a selector.",
        },
        interactive: {
          type: "boolean",
          description:
            "Only controls (links, buttons, fields), as a flat list.",
        },
        text: {
          type: "boolean",
          description:
            "When lines are cut, keep plain text before links (for reading articles or comments).",
        },
        diff: {
          type: "boolean",
          description:
            "Only what was added or removed since the last snapshot of this tab.",
        },
        urls: { type: "boolean", description: "Show where links point." },
        maxLines: {
          type: "number",
          description: `Default ${DEFAULT_MAX_LINES}, at most ${MAX_MAX_LINES}.`,
        },
      },
      required: ["tab"],
    },
  },
  {
    name: "browser_click",
    description:
      "Click an element, named by ref or selector. Returns what changed on the page.\n" +
      "If the click loads a new page the result is a snapshot of it; otherwise the lines added and removed since the last snapshot. A tab the click opened is listed in the result.",
    inputSchema: {
      type: "object",
      properties: {
        tab: TAB,
        ref: REF,
        selector: SELECTOR,
        button: {
          type: "string",
          enum: ["left", "right", "middle"],
          description: "Default left.",
        },
        double: { type: "boolean", description: "Double-click." },
      },
      required: ["tab"],
    },
  },
  {
    name: "browser_fill",
    description:
      "Replace the text of an input, textarea or editable element. `submit: true` presses Enter afterwards.\n" +
      "Everything in the field is replaced; to add to what is there use browser_type. " +
      "The ref of an iframe that holds an editor (a mail body, a rich-text field) stands for that editor. " +
      "Returns what changed on the page. For a native <select> use browser_select; for a checkbox or radio button use browser_click.",
    inputSchema: {
      type: "object",
      properties: {
        tab: TAB,
        ref: REF,
        selector: SELECTOR,
        text: {
          type: "string",
          description: "The new content; an empty string clears the field.",
        },
        submit: {
          type: "boolean",
          description: "Press Enter in the field afterwards. Default false.",
        },
      },
      required: ["tab", "text"],
    },
  },
  {
    name: "browser_type",
    description:
      "Type text key by key into the focused element, or into ref / selector after focusing it. Does not clear the field.\n" +
      "For rich-text editors, search boxes with suggestions and fields that react to keys; browser_fill is quicker for a plain input. " +
      "A line break in the text presses Enter. The ref of an iframe that holds an editor (a mail body, a rich-text field) stands for that editor. " +
      "The text goes in at the field's caret, and a click moves the caret to where the click landed, so do not click an editor before typing into it. " +
      "Without ref or selector the keys go to whatever has the focus. Returns what changed on the page.",
    inputSchema: {
      type: "object",
      properties: {
        tab: TAB,
        text: { type: "string", description: "The characters to type." },
        ref: REF,
        selector: SELECTOR,
        delay: {
          type: "number",
          description: `Milliseconds to wait between keys, 0 to ${MAX_KEY_DELAY_MS}. Default 0.`,
        },
        submit: {
          type: "boolean",
          description: "Press Enter afterwards. Default false.",
        },
      },
      required: ["tab", "text"],
    },
  },
  {
    name: "browser_press",
    description:
      'Press a key or a combination, e.g. "Enter", "Escape", "ArrowDown", "Control+A". Returns what changed.\n' +
      "The key goes to the element given by ref or selector, or to whatever has the focus when neither is given (click a field first to focus it).",
    inputSchema: {
      type: "object",
      properties: {
        tab: TAB,
        key: {
          type: "string",
          description: "Key name, with modifiers joined by +.",
        },
        ref: REF,
        selector: SELECTOR,
      },
      required: ["tab", "key"],
    },
  },
  {
    name: "browser_select",
    description:
      "Choose one or more options of a native <select>, each by its value or its visible label. Returns what changed.\n" +
      "For a dropdown the page draws itself (not a <select>), click it open and then click the option.",
    inputSchema: {
      type: "object",
      properties: {
        tab: TAB,
        ref: REF,
        selector: SELECTOR,
        values: {
          type: "array",
          items: { type: "string" },
          description:
            "Values or labels to select; more than one only for a multiple select.",
        },
      },
      required: ["tab", "values"],
    },
  },
  {
    name: "browser_evaluate",
    description:
      "Run JavaScript in the page and get its JSON-serializable result. For what a snapshot cannot read or do.\n" +
      "`code` is an expression, a function (called with the element when ref or selector is given), or statements with `return`; it may be async. undefined comes back as null. It runs in the page, with the page's own access and nothing more, and it can change the page. For long text: `document.querySelector(sel).innerText`.",
    inputSchema: {
      type: "object",
      properties: {
        tab: TAB,
        code: { type: "string", description: "JavaScript to run in the page." },
        ref: REF,
        selector: SELECTOR,
      },
      required: ["tab", "code"],
    },
  },
  {
    name: "browser_wait_for",
    description:
      "Wait until text, an element or an address shows up in a tab, or with `gone: true` until it is no longer there.\n" +
      `Give at least one of text, ref, selector, url; all that are given have to hold. Gives up after timeoutMs (default ${DEFAULT_WAIT_MS}, at most ${MAX_WAIT_MS}). ` +
      "A JavaScript dialog (alert / confirm / prompt) is answered by the user in Thinkite, not by you: a call that opens one waits for them.",
    inputSchema: {
      type: "object",
      properties: {
        tab: TAB,
        text: {
          type: "string",
          description: "Visible text; a substring is enough, case is ignored.",
        },
        ref: REF,
        selector: SELECTOR,
        url: { type: "string", description: "A piece of the tab's address." },
        gone: {
          type: "boolean",
          description:
            "Wait for the text or element to disappear (or the address to stop matching) instead.",
        },
        timeoutMs: {
          type: "number",
          description: `Default ${DEFAULT_WAIT_MS}.`,
        },
      },
      required: ["tab"],
    },
  },
];

const given = (value: unknown) =>
  value !== undefined && value !== null && value !== "";

function tabOf(browser: AgentBrowser, args: Args): Page {
  if (!given(args.tab))
    throw new Error(
      '`tab` is required: a tab id such as "t2" (see browser_tabs).',
    );
  return browser.pageFor(args.tab);
}

interface Target {
  locator: Locator;
  ref?: string;
  selector?: string;
}

/** The element a tool acts on, if the call names one. */
function target(page: Page, args: Args): Target | null {
  const hasRef = given(args.ref);
  const hasSelector = given(args.selector);
  if (hasRef && hasSelector)
    throw new Error("Give `ref` or `selector`, not both.");
  if (hasRef) {
    const ref = String(args.ref).replace(/^\[?ref=|\]$/g, "");
    if (!/^(f\d+)?e\d+$/.test(ref))
      throw new Error(
        `"${String(args.ref)}" is not a ref. Refs look like "e12" and come from browser_snapshot.`,
      );
    return { locator: page.getByRef(ref), ref };
  }
  if (hasSelector) {
    const selector = String(args.selector);
    return { locator: page.locator(selector), selector };
  }
  return null;
}

function requiredTarget(page: Page, args: Args): Target {
  const element = target(page, args);
  if (!element)
    throw new Error(
      "Name the element with `ref` (from browser_snapshot) or `selector`.",
    );
  return element;
}

/** How the result names the element: its line in the last snapshot when
 *  the agent used a ref, else the selector. */
function nameOf(
  browser: AgentBrowser,
  page: Page,
  element: Target | null,
): string {
  if (!element) return "";
  if (element.selector) return element.selector;
  const ref = element.ref ?? "";
  return browser.lineOf(page, ref) ?? ref;
}

const header = async (browser: AgentBrowser, page: Page) =>
  `tab: ${await browser.describe(page)}`;

/**
 * A ref that is not on the page will never be: say so at once instead of
 * waiting out Playwright's 10 s. (A selector may be for something still on
 * its way, so that one is left to Playwright's own wait.)
 */
async function present(element: Target | null): Promise<void> {
  if (!element?.ref) return;
  if ((await element.locator.count()) === 0)
    throw new Error(
      `There is no element with ref ${element.ref} on the page now (aria-ref=${element.ref}).`,
    );
}

/** Tabs that appeared during this call (a link with target=_blank,
 *  window.open). */
async function opened(browser: AgentBrowser, except: Page): Promise<string[]> {
  const lines: string[] = [];
  for (const page of browser.opened)
    if (page !== except && !page.isClosed())
      lines.push(`[a new tab opened: ${await browser.describe(page)}]`);
  return lines;
}

/** Runs an action and reports what it changed. `did` says what was done;
 *  as a function it is asked after the action. */
function act(
  browser: AgentBrowser,
  page: Page,
  did: string | (() => string),
  run: () => Promise<unknown>,
): Promise<string> {
  // The page has to settle as well as take the action: a hidden page's
  // timers run about once a second.
  return browser.acting(() => acted(browser, page, did, run));
}

async function acted(
  browser: AgentBrowser,
  page: Page,
  did: string | (() => string),
  run: () => Promise<unknown>,
): Promise<string> {
  const id = browser.idOf(page);
  const urlBefore = page.url();
  await browser.baseline(page);
  const documentsBefore = browser.documentsOf(page);
  await run();
  const done = typeof did === "function" ? did() : did;
  if (page.isClosed())
    return [`tab: ${id} (closed)`, done, ...(await opened(browser, page))].join(
      "\n",
    );
  await browser.settle(page, ACTION_SETTLE_MS);
  const newDocument = browser.documentsOf(page) !== documentsBefore;
  if (newDocument) await browser.settle(page, NAVIGATE_SETTLE_MS);
  const out = [await header(browser, page), done];
  if (page.url() !== urlBefore) out.push(`[the tab went from ${urlBefore}]`);
  out.push(...(await opened(browser, page)));
  if (newDocument)
    out.push(
      "[a new page loaded; its snapshot:]",
      await browser.snapshot(page, {}),
    );
  else
    out.push(
      await browser.snapshot(page, { diff: true, maxLines: DIFF_LINES }),
    );
  return out.join("\n");
}

/** The pause between keys a call gets: what it asked for, within the
 *  limits. `note` says so when the pause had to be shortened. */
export function typingPace(
  length: number,
  delay: unknown,
): { delay: number; note: string } {
  if (!given(delay)) return { delay: 0, note: "" };
  if (typeof delay !== "number" || !Number.isFinite(delay) || delay < 0)
    throw new Error(
      `\`delay\` is a number of milliseconds, 0 to ${MAX_KEY_DELAY_MS}.`,
    );
  const asked = Math.min(Math.round(delay), MAX_KEY_DELAY_MS);
  const fits = Math.floor(TYPE_BUDGET_MS / Math.max(1, length));
  if (asked <= fits) return { delay: asked, note: "" };
  return {
    delay: fits,
    note: ` (${fits} ms between keys, not ${asked}: the typing has to fit in ${TYPE_BUDGET_MS / 1000} s)`,
  };
}

const EDITABLE =
  '[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"], textarea, input:not([type="hidden"])';

/**
 * Where text meant for this element goes. A rich-text editor is often an
 * iframe, and the snapshot folds the nameless editable element inside it
 * away, so the iframe's ref is the one an agent has: it stands for the editor
 * inside. What is done with the result is Playwright's own fill and focus.
 */
async function editorIn(locator: Locator): Promise<Locator> {
  const tag = await locator.evaluate((el) => el.tagName);
  if (tag !== "IFRAME" && tag !== "FRAME") return locator;
  const frame = locator.contentFrame();
  const body = frame.locator("body");
  const whole = await body.evaluate(
    (el) =>
      (el as HTMLElement).isContentEditable ||
      el.ownerDocument.designMode === "on",
  );
  if (whole) return body;
  const inner = frame.locator(EDITABLE).first();
  if ((await inner.count()) === 0)
    throw new Error(
      "That iframe holds no text field or editor to put text in. For keys meant for the frame itself, click it and call browser_type without ref or selector.",
    );
  return inner;
}

/** Keys with nothing focused go nowhere: say so instead of typing. */
async function requireFocus(page: Page): Promise<void> {
  const focused = await page.evaluate(() => {
    const active = document.activeElement;
    if (!active) return false;
    if (active === document.body || active === document.documentElement)
      return document.designMode === "on" || document.body.isContentEditable;
    return true;
  });
  if (!focused)
    throw new Error(
      "Nothing has the focus in this tab, so the keys would go nowhere: click the field first, or name it with `ref` or `selector`.",
    );
}

const AsyncFunction = (async () => undefined).constructor as new (
  ...parts: string[]
) => (element?: unknown) => Promise<unknown>;

const HANDLERS: Record<string, Handler> = {
  async browser_tabs(browser, args) {
    const action = args.action ?? "list";
    if (action === "new") {
      const address = given(args.url) ? browser.webAddress(args.url) : "";
      const page = await browser.newPage();
      if (address) await page.goto(address, { waitUntil: "domcontentloaded" });
      return header(browser, page);
    }
    if (action === "close") {
      const page = tabOf(browser, args);
      if (!browser.isMine(page))
        throw new Error(
          `${String(args.tab)} is ${browser.ownerOf(page)} tab, not one you opened. It stays open.`,
        );
      await page.close();
      return `closed ${String(args.tab)}`;
    }
    if (action !== "list")
      throw new Error('`action` is "list", "new" or "close".');
    const lines: string[] = [];
    for (const page of browser.allPages())
      lines.push(`${await browser.describe(page)} — ${browser.ownerOf(page)}`);
    return lines.join("\n") || "no tabs";
  },

  async browser_navigate(browser, args) {
    const move = args.action;
    if (
      move !== undefined &&
      move !== "back" &&
      move !== "forward" &&
      move !== "reload"
    )
      throw new Error('`action` is "back", "forward" or "reload".');
    if (!move && !given(args.url))
      throw new Error("Give `url`, or `action` (back, forward, reload).");
    if (move && !given(args.tab)) throw new Error(`\`${move}\` needs \`tab\`.`);
    const address = move ? "" : browser.webAddress(args.url);
    const page = given(args.tab)
      ? browser.pageFor(args.tab)
      : await browser.newPage();
    const urlBefore = page.url();
    let note = "";
    if (move === "reload") await page.reload({ waitUntil: "domcontentloaded" });
    else if (move) {
      // "commit", not "domcontentloaded": a page that comes back from the
      // browser's back/forward cache fires no DOMContentLoaded, and
      // Playwright then waits its full 30 s. settle() does the waiting.
      const response = await (move === "back"
        ? page.goBack({ waitUntil: "commit" })
        : page.goForward({ waitUntil: "commit" }));
      if (response === null && page.url() === urlBefore)
        note = `[there is no page to go ${move} to]`;
    } else await page.goto(address, { waitUntil: "domcontentloaded" });
    const quiet = await browser.settle(page, NAVIGATE_SETTLE_MS);
    browser.dropBaseline(page);
    const out = [await header(browser, page)];
    if (note) out.push(note);
    if (!quiet)
      out.push(
        `[the page was still loading or changing after ${NAVIGATE_SETTLE_MS / 1000} s; this is how it looked then]`,
      );
    if (args.snapshot !== false) out.push(await browser.snapshot(page, {}));
    return out.join("\n");
  },

  async browser_snapshot(browser, args) {
    const page = tabOf(browser, args);
    const { tab: _tab, ...options } = args;
    return `${await header(browser, page)}\n${await browser.snapshot(page, options as SnapshotRequest)}`;
  },

  async browser_click(browser, args) {
    const page = tabOf(browser, args);
    const element = requiredTarget(page, args);
    const button = args.button ?? "left";
    if (button !== "left" && button !== "right" && button !== "middle")
      throw new Error('`button` is "left", "right" or "middle".');
    const verb = args.double
      ? "double-clicked"
      : button === "left"
        ? "clicked"
        : `${button}-clicked`;
    const did = `${verb}: ${nameOf(browser, page, element)}`;
    await present(element);
    return act(browser, page, did, () =>
      args.double
        ? element.locator.dblclick({ button })
        : element.locator.click({ button }),
    );
  },

  async browser_fill(browser, args) {
    const page = tabOf(browser, args);
    const element = requiredTarget(page, args);
    const text = args.text;
    if (typeof text !== "string")
      throw new Error("`text` is required (a string; empty clears the field).");
    const did = `filled: ${nameOf(browser, page, element)}${args.submit ? ", then pressed Enter" : ""}`;
    await present(element);
    return act(browser, page, did, async () => {
      const field = await editorIn(element.locator);
      await field.fill(text);
      if (args.submit) await field.press("Enter");
    });
  },

  async browser_type(browser, args) {
    const page = tabOf(browser, args);
    const text = args.text;
    if (typeof text !== "string" || !text)
      throw new Error("`text` is required: the characters to type.");
    if (text.length > MAX_TYPE_CHARS)
      throw new Error(
        `\`text\` is ${text.length} characters and browser_type takes at most ${MAX_TYPE_CHARS}: use browser_fill for long text, or type it in parts.`,
      );
    const element = target(page, args);
    const pace = typingPace(text.length, args.delay);
    const into = element
      ? `into: ${nameOf(browser, page, element)}`
      : "into the focused element";
    const enter = args.submit ? ", then pressed Enter" : "";
    const did = `typed ${text.length} character${text.length === 1 ? "" : "s"} ${into}${pace.note}${enter}`;
    await present(element);
    return act(browser, page, did, async () => {
      if (element) await (await editorIn(element.locator)).focus();
      else await requireFocus(page);
      await page.keyboard.type(text, { delay: pace.delay });
      if (args.submit) await page.keyboard.press("Enter");
    });
  },

  async browser_press(browser, args) {
    const page = tabOf(browser, args);
    const key = args.key;
    if (typeof key !== "string" || !key)
      throw new Error('`key` is required, e.g. "Enter" or "Control+A".');
    const element = target(page, args);
    const did = `pressed ${key}${element ? ` in: ${nameOf(browser, page, element)}` : ""}`;
    await present(element);
    return act(browser, page, did, () =>
      element ? element.locator.press(key) : page.keyboard.press(key),
    );
  },

  async browser_select(browser, args) {
    const page = tabOf(browser, args);
    const element = requiredTarget(page, args);
    const values = Array.isArray(args.values)
      ? args.values.map(String)
      : typeof args.values === "string"
        ? [args.values]
        : null;
    if (!values)
      throw new Error("`values` is required: the values or labels to select.");
    const name = nameOf(browser, page, element);
    await present(element);
    let chosen: string[] = [];
    return act(
      browser,
      page,
      () =>
        `selected in: ${name}; its selected value${chosen.length === 1 ? " is" : "s are"} now ${JSON.stringify(chosen)}`,
      async () => {
        chosen = await element.locator.selectOption(values);
      },
    );
  },

  async browser_evaluate(browser, args) {
    const page = tabOf(browser, args);
    const code = args.code;
    if (typeof code !== "string" || !code.trim())
      throw new Error("`code` is required.");
    const element = target(page, args);
    await present(element);
    const urlBefore = page.url();
    // The code becomes the body of a function that Playwright sends to the
    // page as text. Building the function here only parses the code (that is
    // how an expression is told from statements); it is never called in this
    // process. A string handed to `page.evaluate` is not called when it is a
    // function expression, hence the wrapper.
    let inPage: (element?: unknown) => Promise<unknown>;
    try {
      inPage = new AsyncFunction(
        "element",
        `const __value = (\n${code}\n);\nreturn typeof __value === "function" ? __value(element) : __value;`,
      );
    } catch {
      try {
        inPage = new AsyncFunction("element", code);
      } catch (error) {
        throw new Error(
          `The code does not parse: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const value = await (element
      ? element.locator.evaluate(inPage)
      : page.evaluate(inPage));
    const out = [await header(browser, page)];
    if (!page.isClosed() && page.url() !== urlBefore)
      out.push(`[the tab went from ${urlBefore}]`);
    out.push(...(await opened(browser, page)));
    let text: string | undefined;
    try {
      // undefined inside an object or array is written as null: JSON would
      // drop the key without a word.
      text =
        typeof value === "string"
          ? value
          : JSON.stringify(value, (_key, item: unknown) =>
              item === undefined ? null : item,
            );
    } catch {
      text = String(value);
    }
    out.push(text === undefined ? "null" : text);
    return out.join("\n");
  },

  async browser_wait_for(browser, args) {
    const page = tabOf(browser, args);
    const element = target(page, args);
    const text = typeof args.text === "string" ? args.text : "";
    const piece = typeof args.url === "string" ? args.url : "";
    if (!element && !text && !piece)
      throw new Error("Give at least one of `text`, `ref`, `selector`, `url`.");
    const timeout = Math.max(
      100,
      Math.min(MAX_WAIT_MS, Number(args.timeoutMs) || DEFAULT_WAIT_MS),
    );
    const gone = args.gone === true;
    const state = gone ? "hidden" : "visible";
    const started = Date.now();
    const waits: Promise<unknown>[] = [];
    if (element)
      waits.push(element.locator.first().waitFor({ state, timeout }));
    if (text)
      waits.push(page.getByText(text).first().waitFor({ state, timeout }));
    if (piece)
      waits.push(
        page.waitForURL((url) => url.href.includes(piece) !== gone, {
          timeout,
          waitUntil: "commit",
        }),
      );
    const what = [
      text ? `text ${JSON.stringify(text)}` : "",
      element ? `element ${element.ref ?? element.selector}` : "",
      piece ? `address containing ${JSON.stringify(piece)}` : "",
    ]
      .filter(Boolean)
      .join(", ");
    try {
      await Promise.all(waits);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/Timeout/i.test(message)) throw error;
      throw new Error(
        `after ${timeout} ms still ${gone ? "there" : "not there"}: ${what}. Take a snapshot to see the page as it is.`,
      );
    } finally {
      await Promise.allSettled(waits);
    }
    return `${await header(browser, page)}\n${gone ? "gone" : "there"} after ${Date.now() - started} ms: ${what}`;
  },
};

/** The tools as `connectServer` takes them (`ServerLinkOptions.tools`). */
export function browserTools(browser: AgentBrowser): AgentTool[] {
  return DEFINITIONS.map((definition) => {
    const handler = HANDLERS[definition.name];
    if (!handler) throw new Error(`No handler for ${definition.name}`);
    return {
      ...definition,
      call: (args, ctx) => browser.call(handler, args, ctx.sessionID),
    };
  });
}
