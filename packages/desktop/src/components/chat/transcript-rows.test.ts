import { i18n } from "@lingui/core";
import type { SessionMessageInfo } from "@thinkite/client";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import "../../../locales";
import {
  agentSessionOf,
  duration,
  executeSummary,
  groupLabel,
  keepGroupKeys,
  liveStatusOf,
  reuseRows,
  rowsOf,
  toolLine,
} from "./transcript-rows";

beforeEach(() => i18n.activate("en"));

const user = (id: string, created: number) =>
  ({ id, type: "user", text: id, time: { created } }) as SessionMessageInfo;

const assistant = (
  id: string,
  content: unknown[],
  extra: Record<string, unknown> = {},
) =>
  ({
    id,
    type: "assistant",
    content,
    time: { created: 0 },
    ...extra,
  }) as unknown as SessionMessageInfo;

const tool = (id: string, name = "read", status = "completed") => ({
  type: "tool",
  id,
  name,
  state: { status, input: { path: "/a" }, content: [] },
});
const text = (t: string) => ({ type: "text", text: t });
const thought = (t: string) => ({ type: "reasoning", text: t });

const idle = (id: string, outcome: string, created: number) =>
  ({ id, type: "idle", outcome, time: { created } }) as SessionMessageInfo;

const shape = (rows: ReturnType<typeof rowsOf>) =>
  rows.map((r) =>
    r.kind === "group"
      ? `group(${r.items.map((i) => i.key).join(",")})`
      : r.kind,
  );

describe("rowsOf", () => {
  it("shows inline files on the user row, not @-mentioned ones", () => {
    const message = {
      ...user("u1", 1),
      files: [
        {
          data: "AAAA",
          mime: "image/png",
          source: { type: "inline" },
          name: "shot.png",
        },
        {
          data: "BBBB",
          mime: "text/plain",
          source: { type: "file" },
          name: "a.ts",
          mention: { start: 0, end: 5, text: "@a.ts" },
        },
      ],
    } as unknown as SessionMessageInfo;
    const [row] = rowsOf([message]);
    expect(row?.kind === "user" ? row.attachments : null).toEqual([
      {
        name: "shot.png",
        mime: "image/png",
        src: "data:image/png;base64,AAAA",
      },
    ]);
  });

  it("stacks a run of tools and thinking into one group, across steps", () => {
    const rows = rowsOf([
      user("u1", 1),
      assistant("a1", [thought("hm"), tool("t1"), tool("t2", "grep")]),
      assistant("a2", [tool("t3", "glob")]),
      assistant("a3", [text("done")]),
    ]);
    expect(shape(rows)).toEqual([
      "user",
      "group(a1:0,tool:t1,tool:t2,tool:t3)",
      "text",
    ]);
  });

  it("breaks a run at text, and at the next prompt", () => {
    const rows = rowsOf([
      user("u1", 1),
      assistant("a1", [tool("t1"), text("one"), tool("t2", "edit")]),
      user("u2", 2),
      assistant("a2", [tool("t3", "shell")]),
    ]);
    expect(shape(rows)).toEqual([
      "user",
      "group(tool:t1)",
      "text",
      "group(tool:t2)",
      "user",
      "group(tool:t3)",
    ]);
  });

  it("keeps a group's key while the run grows", () => {
    const before = rowsOf([user("u1", 1), assistant("a1", [tool("t1")])]);
    const after = rowsOf([
      user("u1", 1),
      assistant("a1", [tool("t1"), tool("t2")]),
    ]);
    expect(before[1]?.key).toBe(after[1]?.key);
  });

  it("keeps a group's key while older pages land in front of it", () => {
    const seen = new Map<string, string>();
    const page1 = keepGroupKeys(
      rowsOf([assistant("a2", [tool("t3"), tool("t4"), text("done")])]),
      seen,
    );
    const page2 = keepGroupKeys(
      rowsOf([
        assistant("a1", [tool("t1"), tool("t2")]),
        assistant("a2", [tool("t3"), tool("t4"), text("done")]),
      ]),
      seen,
    );
    const page3 = keepGroupKeys(
      rowsOf([
        user("u1", 1),
        assistant("a1", [tool("t1"), tool("t2")]),
        assistant("a2", [tool("t3"), tool("t4"), text("done")]),
      ]),
      seen,
    );
    expect(shape(page3)).toEqual([
      "user",
      "group(tool:t1,tool:t2,tool:t3,tool:t4)",
      "text",
    ]);
    expect(page2[0]?.key).toBe(page1[0]?.key);
    expect(page3[1]?.key).toBe(page1[0]?.key);
  });

  it("gives each group its own key when a run splits", () => {
    const seen = new Map<string, string>();
    keepGroupKeys(rowsOf([assistant("a1", [tool("t1"), tool("t2")])]), seen);
    const split = keepGroupKeys(
      rowsOf([assistant("a1", [tool("t1"), text("x"), tool("t2")])]),
      seen,
    );
    const keys = split.filter((r) => r.kind === "group").map((r) => r.key);
    expect(new Set(keys).size).toBe(2);
  });

  it("shows a finished question alone, hides a waiting one and the todo list", () => {
    const rows = rowsOf([
      user("u1", 1),
      assistant("a1", [
        tool("t1"),
        tool("q1", "question"),
        tool("todo", "todowrite"),
        tool("q2", "question", "running"),
        tool("t2"),
      ]),
    ]);
    expect(shape(rows)).toEqual([
      "user",
      "group(tool:t1)",
      "question",
      "group(tool:t2)",
    ]);
  });

  it("gives each subagent its own line", () => {
    const rows = rowsOf([
      user("u1", 1),
      assistant("a1", [
        tool("t1"),
        tool("s1", "subagent"),
        tool("s2", "task", "running"),
        tool("t2"),
      ]),
    ]);
    expect(shape(rows)).toEqual([
      "user",
      "group(tool:t1)",
      "agent",
      "agent",
      "group(tool:t2)",
    ]);
  });

  it("finds a subagent's session under either spelling of the key", () => {
    const call = (metadata: Record<string, unknown>) =>
      ({
        type: "tool",
        name: "task",
        state: { status: "completed", metadata },
      }) as unknown as Parameters<typeof agentSessionOf>[0];
    expect(agentSessionOf(call({ sessionID: "ses_new" }))).toBe("ses_new");
    expect(agentSessionOf(call({ sessionId: "ses_old" }))).toBe("ses_old");
    expect(agentSessionOf(call({}))).toBeUndefined();
  });

  it("drops blank text and thinking", () => {
    const rows = rowsOf([
      user("u1", 1),
      assistant("a1", [text("  "), thought(""), tool("t1")]),
    ]);
    expect(shape(rows)).toEqual(["user", "group(tool:t1)"]);
  });

  it("ends a run at a note, and reports stops and failures", () => {
    const stopped = rowsOf([
      user("u1", 0),
      assistant("a1", [tool("t1")]),
      idle("i1", "interrupted", 5),
    ]);
    expect(shape(stopped)).toEqual(["user", "group(tool:t1)", "stopped"]);
    // In the middle of a step, the step says so too.
    const midStep = rowsOf([
      user("u1", 0),
      assistant("a1", [tool("t1")], {
        error: { type: "aborted", message: "Step interrupted" },
      }),
      idle("i1", "interrupted", 5),
    ]);
    expect(shape(midStep)).toEqual(["user", "group(tool:t1)", "stopped"]);

    const failed = rowsOf([
      user("u1", 0),
      assistant("a1", [tool("t1")], {
        error: { type: "provider.auth", message: "boom" },
      }),
      idle("i1", "failed", 5),
    ]);
    expect(failed.at(-1)).toMatchObject({
      kind: "error",
      text: "boom",
      isAuth: true,
    });
    expect(failed.filter((r) => r.kind === "error")).toHaveLength(1);
  });

  it("puts the model and the turn's time under its last text, once it's over", () => {
    const flash = { providerID: "deepseek", id: "flash", variant: "max" };
    const rows = rowsOf([
      user("u1", 1000),
      assistant("a1", [text("looking"), tool("t1")], {
        model: flash,
        time: { created: 1000, completed: 3000 },
      }),
      assistant("a2", [text("done"), thought("hm")], {
        model: flash,
        time: { created: 3000, completed: 13000 },
      }),
      user("u2", 20000),
      assistant("a3", [text("still going")], {
        model: flash,
        time: { created: 20000 },
      }),
    ]);
    const metas = rows.flatMap((r) =>
      r.kind === "text" ? [[r.text, r.meta]] : [],
    );
    expect(metas).toEqual([
      ["looking", undefined],
      ["done", { model: flash, durationMs: 12000 }],
      // Unfinished: no time yet.
      ["still going", { model: flash }],
    ]);
    const running = rowsOf(
      [user("u1", 0), assistant("a1", [text("hi")], { model: flash })],
      true,
    );
    expect(running.find((r) => r.kind === "text")).not.toHaveProperty("meta");
  });

  it("gives every row a distinct key", () => {
    const rows = rowsOf([
      assistant("a0", [tool("t0"), text("tail of an older turn")]),
      user("u1", 1),
      assistant("a1", [tool("t1"), text("x")]),
      user("u2", 3),
      assistant("a2", [tool("t2")]),
    ]);
    const keys = rows.map((r) => r.key);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("groupLabel", () => {
  const labelOf = (content: unknown[]) => {
    const group = rowsOf([user("u1", 1), assistant("a1", content)])[1];
    return group?.kind === "group" ? groupLabel(group.items) : "";
  };
  const edit = (file: string) => ({
    ...tool(file, "edit"),
    state: {
      status: "completed",
      input: { path: file, oldString: "a", newString: "b" },
      content: [],
    },
  });

  it("says what was done, edits first", () => {
    expect(
      labelOf([
        thought("x"),
        tool("t1"),
        tool("t2", "grep"),
        tool("t3", "glob"),
        tool("t4", "bash"),
        edit("/src/chart.js"),
      ]),
    ).toBe("Edited chart.js · Ran 1 command · Read 1 file · Searched 2 times");
  });

  it("names other tools, or counts them", () => {
    expect(labelOf([tool("t1", "notion.search")])).toBe("Used notion.search");
    expect(labelOf([tool("t1", "a"), tool("t2", "b")])).toBe("Used 2 tools");
    const script = tool("t1", "execute");
    expect(labelOf([script, edit("/src/chart.js")])).toBe(
      "Edited chart.js · Ran a script",
    );
  });

  it("says it in Chinese", () => {
    i18n.activate("zh");
    expect(labelOf([tool("t1"), tool("t2", "grep"), tool("t3", "bash")])).toBe(
      "已运行 1 条命令 · 已读取 1 个文件 · 已搜索 1 次",
    );
  });

  it("says so when it only thought", () => {
    expect(labelOf([thought("a"), thought("b")])).toBe("Thought");
  });
});

describe("toolLine", () => {
  const call = (
    name: string,
    args: Record<string, unknown>,
    metadata: Record<string, unknown> = {},
  ) =>
    toolLine({
      type: "tool",
      id: "t",
      name,
      state: { status: "completed", input: args, content: [], metadata },
    } as unknown as Parameters<typeof toolLine>[0]);

  it("says what each tool did", () => {
    expect(call("shell", { command: "npm test" }, { exit: 1 })).toEqual({
      icon: "shell",
      title: "Run npm test",
      detail: "Exit code 1",
    });
    expect(call("shell", { command: "ls" }, { exit: 0 })).toEqual({
      icon: "shell",
      title: "Run ls",
    });
    expect(
      call("grep", { pattern: "average", path: "/src" }, { matches: 1 }),
    ).toEqual({ icon: "search", title: "Search average", detail: "1 match" });
    expect(
      call("edit", { path: "a.ts", oldString: "a", newString: "b\nc" }),
    ).toEqual({ icon: "edit", title: "Edit a.ts", detail: "+2 −1" });
    expect(call("skill", { id: "pdf" }).title).toBe("Use the pdf skill");
    expect(call("read", {}).title).toBe("Read");
    expect(call("list", { path: "/src" }).title).toBe("Search /src");
  });
});

describe("reuseRows", () => {
  it("keeps the rows that say the same, and only those", () => {
    const first = [user("u1", 1), assistant("a1", [text("done"), tool("t1")])];
    const last = rowsOf(first);
    const next = reuseRows(
      rowsOf([...first, assistant("a2", [text("more")])]),
      last,
    );
    expect(next.map((row, i) => row === last[i])).toEqual([
      true,
      true,
      true,
      false,
    ]);
    const grown = reuseRows(
      rowsOf([user("u1", 1), assistant("a1", [text("done!"), tool("t1")])]),
      last,
    );
    expect(grown[0]).toBe(last[0]);
    expect(grown[1]).not.toBe(last[1]);
  });
});

describe("liveStatusOf", () => {
  const at = (content: unknown[], extra = {}) =>
    liveStatusOf([user("u1", 1), assistant("a1", content, extra)], null);

  it("says what a running turn is at", () => {
    expect(liveStatusOf([user("u1", 1)], null)).toMatchObject({
      text: "Working",
    });
    expect(at([thought("hm")])).toMatchObject({ text: "Thinking" });
    expect(at([tool("t1", "shell", "running")])).toMatchObject({
      text: "Working",
    });
    expect(liveStatusOf([user("u1", 1)], "approval")).toMatchObject({
      text: "Waiting for your approval",
    });
  });

  it("says nothing while text streams in", () => {
    expect(at([text("so")])).toBeNull();
  });

  it("counts down to the next try", () => {
    const retry = {
      attempt: 2,
      at: 9000,
      error: { type: "x", message: "busy" },
    };
    expect(at([], { retry })).toEqual({
      kind: "retry",
      attempt: 2,
      at: 9000,
      reason: "busy",
    });
  });
});

describe("executeSummary", () => {
  const run = (code: string, toolCalls?: unknown) =>
    ({
      type: "tool",
      id: "t",
      name: "execute",
      state: {
        status: "completed",
        input: { code },
        content: [],
        metadata: toolCalls === undefined ? {} : { toolCalls },
      },
    }) as unknown as Parameters<typeof executeSummary>[0];

  it("names the tools the script called, each once, in call order", () => {
    expect(
      executeSummary(
        run("const a = await tools.thinkite.server_stop({});", [
          { tool: "thinkite.server_stop", status: "completed" },
          { tool: "thinkite.server_logs", status: "completed" },
          { tool: "thinkite.server_stop", status: "completed" },
        ]),
      ),
    ).toBe("thinkite.server_stop, thinkite.server_logs");
  });

  it("falls back to the script's first line when it called no tool", () => {
    expect(executeSummary(run("\n  return 1 + 1;\n// done", []))).toBe(
      "return 1 + 1;",
    );
    expect(executeSummary(run(""))).toBe("");
  });
});

describe("duration", () => {
  it("reads like a stopwatch", () => {
    expect(duration(400)).toBe("1s");
    expect(duration(63_000)).toBe("1m 3s");
    expect(duration(2 * 3_600_000 + 5 * 60_000)).toBe("2h 5m");
  });
});
