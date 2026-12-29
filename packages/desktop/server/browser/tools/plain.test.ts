import { describe, expect, it } from "vite-plus/test";
import { AgentBrowser } from "./agent-browser.ts";
import { browserTools, typingPace } from "./plain.ts";
import { compact } from "./snapshot.ts";

const agent = new AgentBrowser({ ownHosts: ["127.0.0.1:5199"] });
const tools = browserTools(agent);
const tool = (name: string) => {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
};

describe("browser tools", () => {
  it("are the documented names", () => {
    expect(tools.map((t) => t.name)).toEqual([
      "browser_tabs",
      "browser_navigate",
      "browser_snapshot",
      "browser_click",
      "browser_fill",
      "browser_type",
      "browser_press",
      "browser_select",
      "browser_evaluate",
      "browser_wait_for",
    ]);
  });

  // The Code Mode catalog shows only the first line of a description,
  // cut at 120 characters.
  it.each(tools.map((t) => [t.name, t.description.split("\n")[0] ?? ""]))(
    "%s keeps its first line under 120 characters",
    (_name, line) => {
      expect(line.length).toBeLessThanOrEqual(120);
      expect(line.length).toBeGreaterThan(20);
    },
  );

  it("say so when no browser is connected, as a tool error", async () => {
    const outcome = await tool("browser_tabs").call({}, { directory: "/p" });
    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain("browser is not connected");
    // The relay is there but the extension is not.
    agent.attach({
      connected: () => false,
      allowed: () => false,
      endpoint: () => "ws://unused",
      acting: () => undefined,
    });
    const again = await tool("browser_navigate").call(
      { url: "example.com" },
      { directory: "/p", sessionID: "ses_1" },
    );
    expect(again.isError).toBe(true);
    expect(again.text).toContain("Thinkite extension");
  });

  it("wait for the user to let the agent in", async () => {
    agent.attach({
      connected: () => true,
      allowed: () => false,
      endpoint: () => "ws://unused",
      acting: () => undefined,
    });
    const outcome = await tool("browser_tabs").call({}, { directory: "/p" });
    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain("Let the agent use your browser");
  });

  it("pace typing as asked, within what a call has time for", () => {
    expect(typingPace(40, undefined)).toEqual({ delay: 0, note: "" });
    expect(typingPace(40, 30)).toEqual({ delay: 30, note: "" });
    // No more than 200 ms between keys.
    expect(typingPace(40, 5000).delay).toBe(200);
    // 1000 keys at 50 ms would take 50 s: the pause is shortened and the result says so.
    const long = typingPace(1000, 50);
    expect(long.delay).toBe(20);
    expect(long.note).toContain("20 ms between keys, not 50");
    expect(() => typingPace(40, "slow")).toThrow(/milliseconds/);
    expect(() => typingPace(40, -1)).toThrow(/milliseconds/);
  });

  it("open web pages only, and never the app itself", () => {
    expect(agent.webAddress("example.com/a?b=1")).toBe(
      "https://example.com/a?b=1",
    );
    expect(agent.webAddress("http://localhost:5300/")).toBe(
      "http://localhost:5300/",
    );
    expect(() => agent.webAddress("file:///etc/hosts")).toThrow(/Only http/);
    expect(() => agent.webAddress("chrome://settings")).toThrow(/Only http/);
    expect(() => agent.webAddress("http://127.0.0.1:5199/session/x")).toThrow(
      /Thinkite itself/,
    );
  });
});

// A page as Playwright's `ariaSnapshot({ mode: "ai" })` writes it.
const PAGE = `- generic [ref=e1]:
  - banner [ref=e2]:
    - heading "Shop" [level=1] [ref=e3]
    - navigation [ref=e4]:
      - link "Home" [ref=e5] [cursor=pointer]:
        - /url: /home
      - text: "|"
      - link "Cart (2)" [ref=e6] [cursor=pointer]:
        - /url: /cart
  - main [ref=e7]:
    - generic [ref=e8]:
      - textbox "Search" [ref=e9]
      - button "Go" [ref=e10] [cursor=pointer]
    - checkbox "In stock only" [ref=e11]
    - paragraph [ref=e12]: Twelve items found.`;

describe("compact snapshot", () => {
  it("folds wrappers, drops link targets and keeps refs one can act on", () => {
    const { text } = compact(PAGE);
    expect(text).toContain('- heading "Shop" [level=1] [ref=e3]');
    expect(text).toContain(
      '- navigation [ref=e4]: link "Home" [ref=e5] · link "Cart (2)" [ref=e6]',
    );
    // A group of leaves goes on one line; plain text loses its role.
    expect(text).toContain(
      '- main [ref=e7]: textbox "Search" [ref=e9] · button "Go" [ref=e10] · checkbox "In stock only" [ref=e11] · Twelve items found.',
    );
    expect(text.split("\n")).toHaveLength(4);
    expect(text).not.toContain("/url");
    expect(text).not.toContain("cursor=pointer");
    expect(text).not.toContain("generic");
  });

  it("shows link targets when asked", () => {
    expect(compact(PAGE, { urls: true }).text).toContain(
      'link "Cart (2)" [ref=e6] -> /cart',
    );
  });

  it("finds lines and says how many matched", () => {
    const { text } = compact(PAGE, { find: "search" });
    const lines = text.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('textbox "Search" [ref=e9]');
    expect(lines[1]).toBe('[1 of 4 lines match "search"]');
  });

  it("lists controls only, flat", () => {
    const { text } = compact(PAGE, { interactive: true });
    expect(text.split("\n")).toEqual([
      '- link "Home" [ref=e5]',
      '- link "Cart (2)" [ref=e6]',
      '- textbox "Search" [ref=e9]',
      '- button "Go" [ref=e10]',
      '- checkbox "In stock only" [ref=e11]',
    ]);
  });

  it("cuts to the line budget, controls and headings first", () => {
    const { text } = compact(PAGE, { maxLines: 3 });
    const lines = text.split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[0]).toContain("banner");
    expect(lines[3]).toMatch(/^\[3 of 4 lines shown/);
  });

  it("diffs against an earlier snapshot: one line for a changed element", () => {
    const before = compact(PAGE).labels;
    const after = PAGE.replace(
      'checkbox "In stock only" [ref=e11]',
      'checkbox "In stock only" [checked] [ref=e11]',
    ).replace("Twelve items found.", "Three items found.");
    const { text } = compact(after, { diff: true }, before);
    expect(text.split("\n")).toEqual([
      '~ checkbox "In stock only" [checked] [ref=e11]   (was: checkbox "In stock only")',
      "+ paragraph: Three items found.",
      "- paragraph: Twelve items found.",
      "[1 changed, 1 added, 1 removed since the last snapshot]",
    ]);
    expect(compact(PAGE, { diff: true }, before).text).toBe(
      "[no changes since the last snapshot]",
    );
  });
});
