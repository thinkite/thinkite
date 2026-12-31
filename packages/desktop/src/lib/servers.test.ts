import { i18n } from "@lingui/core";
import { describe, expect, it } from "vite-plus/test";
import {
  type HostedServer,
  localPort,
  serverForLink,
  serverState,
  stoppedServerAt,
} from "./servers";

i18n.loadAndActivate({ locale: "en", messages: {} });

const entry = (over: Partial<HostedServer>): HostedServer => ({
  id: "srv_1",
  name: "web",
  port: 5180,
  directory: "/proj",
  sessionID: "ses_a",
  status: "running",
  command: "bun run dev",
  ...over,
});

describe("localPort", () => {
  it("reads the port of a page on this Mac", () => {
    expect(localPort("http://localhost:5180/about")).toBe(5180);
    expect(localPort("http://127.0.0.1:5180/")).toBe(5180);
    expect(localPort("http://[::1]:5180/")).toBe(5180);
    expect(localPort("http://app.localhost:5180/")).toBe(5180);
    expect(localPort("http://localhost/")).toBe(80);
  });

  it("leaves other hosts and schemes alone", () => {
    expect(localPort("https://abc.trycloudflare.com/")).toBeUndefined();
    expect(localPort("https://example.com:5180/")).toBeUndefined();
    expect(localPort("about:blank")).toBeUndefined();
    expect(localPort("not a url")).toBeUndefined();
  });
});

describe("serverForLink", () => {
  it("finds the running server listening on a link's port", () => {
    expect(serverForLink([entry({})], "http://localhost:5180/x")?.name).toBe(
      "web",
    );
  });

  it("leaves links no running server serves to the user's browser", () => {
    const ended = entry({ status: "killed" });
    expect(serverForLink([ended], "http://localhost:5180/")).toBeUndefined();
    expect(
      serverForLink([entry({})], "http://localhost:3000/"),
    ).toBeUndefined();
    expect(
      serverForLink([entry({})], "https://example.com:5180/"),
    ).toBeUndefined();
  });
});

describe("stoppedServerAt", () => {
  it("names the ended server of a tab's page", () => {
    const killed = entry({ status: "killed" });
    expect(stoppedServerAt([killed], "http://localhost:5180/about")?.name).toBe(
      "web",
    );
    expect(stoppedServerAt([killed], "http://127.0.0.1:5180/")?.name).toBe(
      "web",
    );
  });

  it("says nothing while something live serves the page, or for other pages", () => {
    const killed = entry({ status: "killed" });
    const again = entry({ name: "web2" });
    expect(
      stoppedServerAt([killed, again], "http://localhost:5180/"),
    ).toBeUndefined();
    expect(stoppedServerAt([killed], "http://localhost:3000/")).toBeUndefined();
    expect(
      stoppedServerAt([killed], "https://example.com:5180/"),
    ).toBeUndefined();
    expect(stoppedServerAt([killed], "about:blank")).toBeUndefined();
  });
});

describe("serverState", () => {
  it("says how a server ended", () => {
    expect(serverState(entry({}))).toBe("Running");
    expect(serverState(entry({ status: "killed" }))).toBe("Stopped");
    expect(serverState(entry({ status: "exited", exit: 1 }))).toBe(
      "Exited (1)",
    );
    expect(serverState(entry({ status: "exited" }))).toBe("Exited");
  });
});
