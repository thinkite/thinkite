import type { SessionMessageInfo } from "@thinkite/client";
import { describe, expect, it } from "vite-plus/test";
import { toolTitle } from "./tool-title";
import { flattenToBlocks, type ToolRenderBlock } from "./transcript-blocks";

// Shapes as opencode 2.1.3 records them (checked against a live service).
function toolRow(
  name: string,
  input: Record<string, unknown>,
  text: string,
  metadata: Record<string, unknown> = {},
): ToolRenderBlock {
  const message = {
    id: "msg_1",
    type: "assistant",
    content: [
      {
        type: "tool",
        id: "call_1",
        name,
        state: {
          status: "completed",
          input,
          content: [{ type: "text", text }],
          metadata,
        },
      },
    ],
  } as unknown as SessionMessageInfo;
  const [block] = flattenToBlocks([message]);
  if (block?.kind !== "tool") throw new Error("expected a tool row");
  return block;
}

const titleOf = (row: ToolRenderBlock) => {
  const { before, what, after } = toolTitle(row.detail, row.summary);
  return before + what + after;
};

describe("flattenToBlocks tool rows", () => {
  it("reads shell as a command", () => {
    const row = toolRow(
      "shell",
      { command: "ls -la\necho done", timeout: 120000, workdir: "/repo" },
      "total 0\n",
      { exit: 0, status: "completed" },
    );
    expect(row.detail).toMatchObject({
      type: "bash",
      command: "ls -la\necho done",
      output: "total 0",
    });
    expect(titleOf(row)).toBe("Ran ls -la");
  });

  it("reads subagent as an agent, without its wrapper", () => {
    const row = toolRow(
      "subagent",
      { agent: "general", description: "Count files", prompt: "Count them." },
      '<subagent sessionID="ses_2" state="completed">\n21 files.\n</subagent>',
      { sessionID: "ses_2", status: "completed" },
    );
    expect(row.detail).toMatchObject({
      type: "agent",
      subagentType: "general",
      prompt: "Count them.",
      output: "21 files.",
    });
    expect(titleOf(row)).toBe("Ran agent Count files");
  });

  it("reads skill by its name, with the skill's text", () => {
    const row = toolRow(
      "skill",
      { id: "opencode" },
      '<skill_content name="OpenCode">\n# Skill: OpenCode\n\nUse this guide.\n</skill_content>',
      { name: "OpenCode", directory: "/builtin" },
    );
    expect(row.detail).toMatchObject({
      type: "skill",
      name: "OpenCode",
      content: "# Skill: OpenCode\n\nUse this guide.",
    });
    expect(titleOf(row)).toBe("Loaded skill OpenCode");
  });

  it("reads execute as code, summed up by the tools it called", () => {
    const row = toolRow(
      "execute",
      { code: 'return search({ query: "x" });' },
      '{ "items": [] }',
      {
        toolCalls: [
          { tool: "search", status: "completed" },
          { tool: "search", status: "completed" },
          { tool: "browser.screenshot", status: "completed" },
        ],
      },
    );
    expect(row.detail).toMatchObject({
      type: "code",
      code: 'return search({ query: "x" });',
      output: '{ "items": [] }',
    });
    expect(titleOf(row)).toBe("Ran code search, browser.screenshot");
  });
});

describe("toolTitle", () => {
  const question = (
    questions: { header: string; answer: string[] }[],
    state: { waiting?: boolean; dismissed?: boolean } = {},
  ) => {
    const { before, what } = toolTitle(
      {
        type: "question",
        questions: questions.map((one) => ({ question: "?", ...one })),
        waiting: false,
        dismissed: false,
        ...state,
      },
      "",
    );
    return before + what;
  };

  it("puts what was asked before the answer", () => {
    const color = { header: "Color", answer: ["Red"] };
    expect(question([color])).toBe("Color · Red");
    expect(question([{ ...color, answer: [] }])).toBe("Color · Unanswered");
    expect(question([color], { dismissed: true })).toBe("Color · Dismissed");
    expect(question([color, color])).toBe("Answered 2 questions");
    expect(question([color], { waiting: true })).toBe("Needs your input");
  });

  it("says a call with nothing to name as well", () => {
    const { before, what, after } = toolTitle(
      { type: "web_search", query: "", output: "" },
      "",
    );
    expect([before, what, after]).toEqual(["Searched the web", "", ""]);
  });
});
