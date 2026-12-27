import { describe, expect, it } from "vite-plus/test";
import {
  type DiffLine,
  highlight,
  highlightPatch,
  numberedLines,
} from "./highlight";

const textOf = (tokens: DiffLine["tokens"]) =>
  tokens.map((t) => t.content).join("");
const colorOf = (tokens: DiffLine["tokens"], text: string) =>
  tokens.find((t) => t.content.includes(text))?.htmlStyle?.color;

describe("highlight", () => {
  it("knows a language by its name or by a file's", () => {
    const [a] = highlight("const a = 1", "typescript");
    const [b] = highlight("const a = 1", "src/a.ts");
    expect(colorOf(a ?? [], "const")).toMatch(/^light-dark\(/);
    expect(b).toEqual(a);
  });

  it("sees a comment that began before the piece it gets", () => {
    const [inside, , after] = highlight(
      " * The const it is.\n */\nconst a = 1;",
      "a.ts",
    );
    const [comment] = highlight("// The const it is.", "a.ts");
    expect(inside?.[0]?.htmlStyle).toEqual(comment?.[0]?.htmlStyle);
    expect(colorOf(after ?? [], "const")).not.toBe(
      comment?.[0]?.htmlStyle?.color,
    );
    // A selector is none.
    expect(highlight("* {\n  margin: 0;\n}", "a.css")).toHaveLength(3);
  });

  it("leaves a file it doesn't know as it is", () => {
    const [line] = highlight("const a = 1", "notes.unknown");
    expect(textOf(line ?? [])).toBe("const a = 1");
  });
});

describe("highlightPatch", () => {
  const patch = [
    "--- a/x.ts",
    "+++ b/x.ts",
    "@@ -1,3 +1,3 @@",
    " const a = 1;",
    "-/* old",
    "+const b = 2;",
    " const c = 3;",
    "@@ -9 +9 @@",
    "--- x",
    "+++ y",
    "\\ No newline at end of file",
    "",
  ].join("\n");

  it("keeps the lines in order, without the headers", () => {
    expect(
      highlightPatch(patch, "x.ts").map((l) => [l.kind, textOf(l.tokens)]),
    ).toEqual([
      ["same", "const a = 1;"],
      ["removed", "/* old"],
      ["added", "const b = 2;"],
      ["same", "const c = 3;"],
      ["gap", ""],
      ["removed", "-- x"],
      ["added", "++ y"],
    ]);
  });

  it("doesn't let a removed comment color the lines that stay", () => {
    const lines = highlightPatch(patch, "x.ts");
    const [first, , added, last] = lines.map((l) => colorOf(l.tokens, "const"));
    expect(first).toBeDefined();
    expect(added).toBe(first);
    expect(last).toBe(first);
  });
});

describe("numberedLines", () => {
  it("takes the numbers off the lines of a file", () => {
    const output =
      "Read file /p/a.ts, lines 9-11\n9: a\n10: \n11: 12: b\n[Output truncated. Continue reading with offset: 12]";
    expect(numberedLines(output)).toEqual({
      start: 9,
      code: "a\n\n12: b",
      note: "[Output truncated. Continue reading with offset: 12]",
    });
  });

  it("leaves what isn't a file's lines alone", () => {
    expect(numberedLines("src/\na.ts")).toBeNull();
    expect(numberedLines("Read file /p/a.ts, 0 lines")).toBeNull();
  });
});
