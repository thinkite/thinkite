import { describe, expect, it } from "vite-plus/test";
import {
  type Attachment,
  buildParts,
  draftOf,
  fileUri,
  type Mention,
  parseSlash,
  splitMentions,
  tokenAt,
} from "./composer-parts";

describe("buildParts", () => {
  const mentions = new Map<string, Mention>([
    ["@src/a b.ts", { kind: "file", path: "src/a b.ts" }],
    ["@General", { kind: "agent", name: "General" }],
    ["@opencode", { kind: "skill", id: "opencode" }],
  ]);

  it("sends each picked mention with the span that names it", () => {
    const text = "read @src/a b.ts then ask @General";
    const parts = buildParts(text, mentions, "/repo", []);
    expect(parts.files).toEqual([
      {
        uri: "file:///repo/src/a%20b.ts",
        name: "a b.ts",
        mention: { start: 5, end: 16, text: "@src/a b.ts" },
      },
    ]);
    expect(parts.agents).toEqual([
      { name: "General", mention: { start: 26, end: 34, text: "@General" } },
    ]);
    expect(parts.skills).toEqual([]);
  });

  it("drops a mention edited out of the text or inside a longer word", () => {
    const parts = buildParts("ask @Generally", mentions, "/repo", []);
    expect(parts.agents).toEqual([]);
  });

  it("adds attachments inline after the mentions", () => {
    const image: Attachment = {
      id: "1",
      name: "shot.png",
      mime: "image/png",
      dataUrl: "data:image/png;base64,AAAA",
    };
    expect(buildParts("look", mentions, "/repo", [image]).files).toEqual([
      { uri: "data:image/png;base64,AAAA", name: "shot.png" },
    ]);
  });
});

describe("splitMentions", () => {
  const split = (text: string, ...mentions: string[]) =>
    splitMentions(text, mentions).map((p) =>
      p.isMention ? `[${p.text}]` : p.text,
    );

  it("cuts out each mention that stands by itself", () => {
    expect(split("ask @General, then @General now", "@General")).toEqual([
      "ask @General, then ",
      "[@General]",
      " now",
    ]);
  });

  it("takes the longer of two that begin alike", () => {
    expect(split("read @a b.ts", "@a", "@a b.ts")).toEqual([
      "read ",
      "[@a b.ts]",
    ]);
  });

  it("gives nothing for an empty line", () => {
    expect(split("", "@a")).toEqual([]);
  });
});

describe("helpers", () => {
  it("keeps absolute paths and encodes each segment", () => {
    expect(fileUri("/repo/", "a#b/c.ts")).toBe("file:///repo/a%23b/c.ts");
    expect(fileUri("/repo", "/etc/hosts")).toBe("file:///etc/hosts");
  });

  it("parses a slash command and its arguments", () => {
    expect(parseSlash("/review  branch main ")).toEqual({
      name: "review",
      args: "branch main",
    });
    expect(parseSlash("/compact")).toEqual({ name: "compact", args: "" });
    expect(parseSlash("not /a command")).toBeNull();
  });
});

describe("draftOf", () => {
  it("gives a sent message back with its files and mentions", () => {
    const draft = draftOf({
      id: "msg_1",
      type: "user",
      text: "fix @src/a.ts like this",
      files: [
        {
          data: "eA==",
          mime: "text/plain",
          source: { type: "uri", uri: "file:///repo/src/a.ts" },
          name: "a.ts",
          mention: { start: 4, end: 13, text: "@src/a.ts" },
        },
        {
          data: "AAAA",
          mime: "image/png",
          source: { type: "inline" },
          name: "shot.png",
        },
      ],
      skills: [{ id: "pdf", mention: { start: 0, end: 4, text: "@pdf" } }],
      time: { created: 1 },
    } as unknown as Parameters<typeof draftOf>[0]);
    expect(draft.text).toBe("fix @src/a.ts like this");
    expect(draft.files).toEqual([
      {
        id: "msg_1:1",
        name: "shot.png",
        mime: "image/png",
        dataUrl: "data:image/png;base64,AAAA",
      },
    ]);
    expect([...draft.mentions]).toEqual([
      ["@src/a.ts", { kind: "file", path: "src/a.ts" }],
      ["@pdf", { kind: "skill", id: "pdf" }],
    ]);
  });
});

describe("tokenAt", () => {
  it("finds the mention being typed", () => {
    expect(tokenAt("see @src/a", 10)).toEqual({
      kind: "mention",
      query: "src/a",
      start: 4,
    });
    expect(tokenAt("@", 1)).toEqual({ kind: "mention", query: "", start: 0 });
    expect(tokenAt("me@home", 7)).toBeNull();
    expect(tokenAt("see @src/a now", 14)).toBeNull();
  });

  it("finds a command only while it is the whole message", () => {
    expect(tokenAt("/rev", 4)).toEqual({
      kind: "command",
      query: "rev",
      start: 0,
    });
    expect(tokenAt("/review it", 4)).toBeNull();
    expect(tokenAt("and /or", 7)).toBeNull();
  });
});
