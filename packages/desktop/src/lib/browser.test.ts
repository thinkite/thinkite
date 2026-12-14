import { describe, expect, it } from "vitest";
import {
  addressToUrl,
  type BrowserTab,
  parseStatus,
  planPage,
} from "./browser";

describe("address bar", () => {
  it("keeps a URL with a scheme", () => {
    expect(addressToUrl("https://example.com/a?b")).toBe(
      "https://example.com/a?b",
    );
  });

  it("opens localhost and bare IPs over http", () => {
    expect(addressToUrl("localhost:3000")).toBe("http://localhost:3000");
    expect(addressToUrl("127.0.0.1:8080/x")).toBe("http://127.0.0.1:8080/x");
  });

  it("opens other hosts over https", () => {
    expect(addressToUrl("example.com")).toBe("https://example.com");
    expect(addressToUrl("docs.example.com:8443/p")).toBe(
      "https://docs.example.com:8443/p",
    );
  });

  it("searches for anything else", () => {
    expect(addressToUrl("electron webview")).toBe(
      "https://duckduckgo.com/?q=electron%20webview",
    );
    expect(addressToUrl("  ")).toBe("about:blank");
  });
});

describe("parseStatus", () => {
  it("reads the extension's tab list", () => {
    expect(
      parseStatus({
        type: "status",
        activeTabId: 7,
        tabs: [
          { tabId: 7, title: "A", url: "https://a.test/", created: true },
          { tabId: 9, title: "B", url: "https://b.test/", created: false },
        ],
        dialog: null,
      }),
    ).toEqual({
      link: "ready",
      activeTabId: 7,
      tabs: [
        { tabId: 7, title: "A", url: "https://a.test/", created: true },
        { tabId: 9, title: "B", url: "https://b.test/", created: false },
      ],
      dialog: null,
    });
  });

  it("says so when no browser is connected", () => {
    expect(
      parseStatus({ type: "status", disconnected: true, tabs: [] }).link,
    ).toBe("no-extension");
  });

  it("leaves out what it cannot read", () => {
    const status = parseStatus({
      activeTabId: 3,
      tabs: [null, { title: "no id" }, { tabId: 4 }],
      dialog: { type: "confirm", message: "Sure?" },
    });
    expect(status.tabs).toEqual([
      { tabId: 4, title: "", url: "", created: false },
    ]);
    // The active tab is not in the list, so nothing is on screen, and a
    // dialog belongs to the tab on screen.
    expect(status.activeTabId).toBeNull();
    expect(status.dialog).toBeNull();
  });

  it("keeps the dialog of the tab on screen", () => {
    expect(
      parseStatus({
        activeTabId: 4,
        tabs: [{ tabId: 4 }],
        dialog: { type: "prompt", message: "Name?", defaultPrompt: "Ada" },
      }).dialog,
    ).toEqual({ type: "prompt", message: "Name?", defaultPrompt: "Ada" });
  });
});

describe("planPage", () => {
  const tab = (tabId: number, url: string, created = true): BrowserTab => ({
    tabId,
    url,
    title: "",
    created,
  });

  it("puts the page in place of the blank tab the panel is on", () => {
    expect(
      planPage(
        { tabs: [tab(1, "about:blank")], activeTabId: 1 },
        "http://localhost:5180/",
        "origin",
      ),
    ).toEqual({ do: "goto" });
  });

  it("selects the tab already on the origin, wherever it went", () => {
    const tabs = [
      tab(1, "http://localhost:5180/settings"),
      tab(2, "https://example.com/"),
    ];
    expect(
      planPage({ tabs, activeTabId: 2 }, "http://localhost:5180/", "origin"),
    ).toEqual({ do: "select", tabId: 1 });
    expect(
      planPage({ tabs, activeTabId: 1 }, "http://localhost:5180/", "origin"),
    ).toEqual({ do: "nothing" });
  });

  it("by address, opens another page of a site the user has open", () => {
    const tabs = [tab(1, "https://github.com/a")];
    expect(
      planPage({ tabs, activeTabId: 1 }, "https://github.com/b", "url"),
    ).toEqual({ do: "open" });
    expect(
      planPage({ tabs, activeTabId: 1 }, "https://github.com/a", "url"),
    ).toEqual({ do: "nothing" });
  });

  it("never takes a tab the user lent, even a blank one", () => {
    expect(
      planPage(
        { tabs: [tab(1, "about:blank", false)], activeTabId: 1 },
        "http://localhost:5180/",
        "origin",
      ),
    ).toEqual({ do: "open" });
  });

  it("opens a tab when there is none", () => {
    expect(
      planPage({ tabs: [], activeTabId: null }, "https://example.com/", "url"),
    ).toEqual({ do: "open" });
  });
});
