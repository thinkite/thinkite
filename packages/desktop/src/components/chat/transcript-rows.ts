import { plural, t } from "@lingui/core/macro";
import {
  type ModelRef,
  type SessionMessageInfo,
  toolDiffs,
  toolSummary,
} from "@thinkite/client";

// The transcript's row model: the server's messages turned into the rows the
// list renders. Kept apart from the view so it can be tested on recorded
// transcripts.

export type AssistantMessage = Extract<
  SessionMessageInfo,
  { type: "assistant" }
>;
type Part = AssistantMessage["content"][number];
export type ReasoningPart = Extract<Part, { type: "reasoning" }>;
export type ToolPart = Extract<Part, { type: "tool" }>;

/** One line inside a tool group: a tool call, or a stretch of thinking. */
export type GroupItem =
  | { key: string; kind: "tool"; tool: ToolPart }
  | { key: string; kind: "reasoning"; part: ReasoningPart };

export interface UserAttachment {
  name: string;
  mime: string;
  /** `data:` URI of the file. */
  src: string;
}

/** What the line under a turn's last text says. */
export interface ReplyMeta {
  /** The model (and reasoning variant) that wrote the text. */
  model: ModelRef;
  /** Prompt to the turn's last finished step; absent when unknown. */
  durationMs?: number;
}

export type TranscriptRow =
  | {
      key: string;
      kind: "user";
      messageId: string;
      text: string;
      created: number;
      /** Files sent inline (pasted, dropped); @-mentioned ones are in the text. */
      attachments: UserAttachment[];
    }
  | { key: string; kind: "text"; text: string; meta?: ReplyMeta }
  | { key: string; kind: "group"; items: GroupItem[] }
  /** Questions the user answered. */
  | { key: string; kind: "question"; tool: ToolPart }
  /** A subagent's run, on a line of its own. */
  | { key: string; kind: "agent"; tool: ToolPart }
  | { key: string; kind: "note"; text: string }
  | { key: string; kind: "stopped" }
  /** `isAuth`: the provider refused the API key. */
  | { key: string; kind: "error"; text: string; isAuth: boolean };

type SessionError = NonNullable<AssistantMessage["error"]>;
/** The provider refused the key: another try won't help. */
const AUTH_ERROR = "provider.auth";
/** The user stopped the turn in the middle of this step. */
const ABORTED = "aborted";

/** "12s", "1m 3s", "2h 5m". */
export function duration(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** The session a subagent call runs in, once the service has made it.
 *  Calls recorded by earlier opencode versions spell the key `sessionId`. */
export function agentSessionOf(tool: ToolPart): string | undefined {
  if (tool.state.status !== "running" && tool.state.status !== "completed")
    return undefined;
  const meta = tool.state.metadata;
  const id = meta?.sessionID ?? meta?.sessionId;
  return typeof id === "string" ? id : undefined;
}

/** A Code Mode run's script (`execute`'s input). */
export function executeCode(tool: ToolPart): string {
  const input = tool.state.input as { code?: unknown } | undefined;
  return typeof input?.code === "string" ? input.code : "";
}

/**
 * What a Code Mode run's line says: the tools its script called, in the
 * order first called (`metadata.toolCalls`, as opencode's TUI lists them),
 * or the script's first line when it called none.
 */
export function executeSummary(tool: ToolPart): string {
  const state = tool.state as { metadata?: { toolCalls?: unknown } };
  const calls = state.metadata?.toolCalls;
  const names = Array.isArray(calls)
    ? calls.flatMap((call: unknown) => {
        const name = (call as { tool?: unknown } | null)?.tool;
        return typeof name === "string" && name !== "" ? [name] : [];
      })
    : [];
  if (names.length > 0) return [...new Set(names)].join(", ");
  return executeCode(tool).trim().split("\n", 1)[0] ?? "";
}

/** What a tool call's line says. */
export interface ToolLine {
  icon: "file" | "search" | "shell" | "edit" | "web" | "skill" | "tool";
  title: string;
  detail?: string;
}

const input = (tool: ToolPart) =>
  (typeof tool.state.input === "object" ? tool.state.input : {}) as Record<
    string,
    unknown
  >;

function metadata(tool: ToolPart, key: string): unknown {
  const state = tool.state as { metadata?: Record<string, unknown> };
  return state.metadata?.[key];
}

function added(tool: ToolPart): string | undefined {
  const diffs = toolDiffs(tool);
  const plus = diffs.reduce((n, d) => n + d.additions, 0);
  const minus = diffs.reduce((n, d) => n + d.deletions, 0);
  return (
    [plus > 0 && `+${plus}`, minus > 0 && `−${minus}`]
      .filter(Boolean)
      .join(" ") || undefined
  );
}

const isShell = (tool: ToolPart) =>
  tool.name === "shell" || tool.name === "bash";
const isSearch = (tool: ToolPart) =>
  tool.name === "grep" || tool.name === "glob" || tool.name === "list";
const isEdit = (tool: ToolPart) =>
  tool.name === "edit" || tool.name === "write" || tool.name === "patch";

/** Files a call that edits wrote, by name. */
const editedFiles = (tool: ToolPart) =>
  toolDiffs(tool).map((d) => d.file.split("/").at(-1) ?? d.file);

/** What it searches for: a pattern, or the place it lists. */
function searched(tool: ToolPart): string {
  const { pattern } = input(tool);
  return typeof pattern === "string" ? pattern : toolSummary(tool);
}

function skillOf(tool: ToolPart): string | undefined {
  const { id } = input(tool);
  return typeof id === "string" ? id : undefined;
}

export function toolLine(tool: ToolPart): ToolLine {
  // Nothing while the call streams in: then the line has only the verb.
  const what = toolSummary(tool);
  const withDetail = (line: ToolLine, detail: string | undefined): ToolLine =>
    detail === undefined ? line : { ...line, detail };
  if (tool.name === "read")
    return { icon: "file", title: what ? t`Read ${what}` : t`Read` };
  if (isSearch(tool)) {
    const n =
      tool.name === "glob"
        ? metadata(tool, "count")
        : metadata(tool, "matches");
    const pattern = searched(tool);
    return withDetail(
      { icon: "search", title: pattern ? t`Search ${pattern}` : t`Search` },
      typeof n !== "number"
        ? undefined
        : tool.name === "glob"
          ? plural(n, { one: "# file", other: "# files" })
          : plural(n, { one: "# match", other: "# matches" }),
    );
  }
  if (isShell(tool)) {
    const exit = metadata(tool, "exit");
    return withDetail(
      { icon: "shell", title: what ? t`Run ${what}` : t`Run` },
      typeof exit === "number" && exit !== 0 ? t`Exit code ${exit}` : undefined,
    );
  }
  if (tool.name === "write")
    return withDetail(
      { icon: "edit", title: what ? t`Write ${what}` : t`Write` },
      added(tool),
    );
  if (isEdit(tool)) {
    const files = tool.name === "patch" ? editedFiles(tool).join(", ") : "";
    const names = files || what;
    return withDetail(
      { icon: "edit", title: names ? t`Edit ${names}` : t`Edit` },
      added(tool),
    );
  }
  if (tool.name === "webfetch")
    return { icon: "web", title: what ? t`Open ${what}` : t`Open` };
  if (tool.name === "websearch")
    return {
      icon: "web",
      title: what ? t`Search the web for ${what}` : t`Search the web`,
    };
  if (tool.name === "skill") {
    const skill = skillOf(tool);
    return {
      icon: "skill",
      title: skill ? t`Use the ${skill} skill` : t`Use a skill`,
    };
  }
  if (tool.name === "execute")
    return withDetail(
      { icon: "tool", title: t`Run a script` },
      executeSummary(tool) || undefined,
    );
  return withDetail(
    { icon: "tool", title: t`Use ${tool.name}` },
    what || undefined,
  );
}

/** What a call did that is neither of files nor a command. */
function doneLabel(tool: ToolPart): string {
  const what = toolSummary(tool);
  if (tool.name === "webfetch")
    return what ? t`Opened ${what}` : t`Opened a page`;
  if (tool.name === "websearch")
    return what ? t`Searched the web for ${what}` : t`Searched the web`;
  if (tool.name === "skill") {
    const skill = skillOf(tool);
    return skill ? t`Used the ${skill} skill` : t`Used a skill`;
  }
  if (tool.name === "execute") return t`Ran a script`;
  return t`Used ${tool.name}`;
}

/** Whether a call went wrong: it failed, or its command did. */
export function isFailed(tool: ToolPart): boolean {
  if (tool.state.status === "error") return true;
  const exit = metadata(tool, "exit");
  return isShell(tool) && typeof exit === "number" && exit !== 0;
}

export const isPending = (tool: ToolPart): boolean =>
  tool.state.status === "streaming" || tool.state.status === "running";

/** What a run of steps did: "Edited chart.js · Ran 2 commands". */
export function groupLabel(items: readonly GroupItem[]): string {
  const tools = items.flatMap((i) => (i.kind === "tool" ? [i.tool] : []));
  const edits = tools.filter(isEdit);
  const files = [...new Set(edits.flatMap(editedFiles))];
  const commands = tools.filter(isShell).length;
  const reads = new Set(
    tools.filter((t) => t.name === "read").map((t) => toolSummary(t)),
  ).size;
  const searches = tools.filter(isSearch).length;
  const others = tools.filter(
    (t) => t.name !== "read" && !isShell(t) && !isSearch(t) && !isEdit(t),
  );
  const [only] = others;
  const names = files.join(", ");
  return (
    [
      files.length > 3
        ? t`Edited ${files.length} files`
        : names && t`Edited ${names}`,
      commands > 0 &&
        plural(commands, { one: "Ran # command", other: "Ran # commands" }),
      only !== undefined &&
        (others.length > 1 ? t`Used ${others.length} tools` : doneLabel(only)),
      reads > 0 && plural(reads, { one: "Read # file", other: "Read # files" }),
      searches > 0 &&
        plural(searches, { one: "Searched once", other: "Searched # times" }),
    ]
      .filter(Boolean)
      .join(" · ") || (tools.length > 0 ? t`Working` : t`Thought`)
  );
}

/** What the user was asked, each with the answer. */
export function answersOf(
  tool: ToolPart,
): { question: string; answer: string }[] {
  const { questions } = input(tool);
  const answers = metadata(tool, "answers");
  if (!Array.isArray(questions)) return [];
  return questions.map((q: { question?: unknown }, i) => {
    const answer: unknown = Array.isArray(answers) ? answers[i] : undefined;
    return {
      question: String(q.question ?? ""),
      answer:
        (Array.isArray(answer) ? answer.join(", ") : "").trim() || t`Skipped`,
    };
  });
}

/**
 * Rows the way opencode desktop's default ("compact") timeline lays them
 * out: the agent's text stays in the open, and every run of tool calls and
 * thinking between two pieces of text stacks into one collapsed
 * row — across the turn's steps too, since a step boundary is not text.
 * Text, notes and the next prompt end a run. A subagent stands on its own
 * (opencode's "separate" placement), as does a finished question (while it
 * waits, its card replaces the composer); the todo list is not shown, as
 * in opencode.
 *
 * Like opencode, a turn's last text gets a line with its model and how
 * long the turn took, once the turn is over: every turn but the last, and
 * the last too unless `running`.
 */
export function rowsOf(
  messages: readonly SessionMessageInfo[],
  running = false,
): TranscriptRow[] {
  const out: TranscriptRow[] = [];
  // The turn being read: when its prompt was sent (unknown when the page
  // starts mid-turn), its latest text row and the latest step to finish.
  let turn: {
    started?: number;
    text?: { index: number; model: ModelRef };
    completed?: number;
  } = {};
  const endTurn = () => {
    const text = turn.text;
    const row = text && out[text.index];
    if (text !== undefined && row?.kind === "text") {
      const { started, completed } = turn;
      out[text.index] = {
        ...row,
        meta: {
          model: text.model,
          ...(started !== undefined &&
          completed !== undefined &&
          completed >= started
            ? { durationMs: completed - started }
            : {}),
        },
      };
    }
    turn = {};
  };
  let group: GroupItem[] = [];
  const close = () => {
    const first = group[0];
    if (first !== undefined)
      out.push({ key: `group:${first.key}`, kind: "group", items: group });
    group = [];
  };
  const push = (row: TranscriptRow) => {
    close();
    out.push(row);
  };
  const note = (key: string, text: string) => push({ key, kind: "note", text });
  const error = (key: string, { type, message }: SessionError) =>
    push({ key, kind: "error", text: message, isAuth: type === AUTH_ERROR });

  messages.forEach((message, index) => {
    switch (message.type) {
      case "user":
        endTurn();
        turn.started = message.time.created;
        push({
          key: message.id,
          kind: "user",
          messageId: message.id,
          text: message.text,
          created: message.time.created,
          attachments: (message.files ?? [])
            .filter((f) => f.mention === undefined)
            .map((f, i) => ({
              name: f.name ?? `attachment-${i + 1}`,
              mime: f.mime,
              src: `data:${f.mime};base64,${f.data}`,
            })),
        });
        break;
      case "assistant":
        message.content.forEach((part, i) => {
          const key = `${message.id}:${i}`;
          if (part.type === "text") {
            if (part.text.trim() !== "") {
              push({ key, kind: "text", text: part.text });
              turn.text = { index: out.length - 1, model: message.model };
            }
          } else if (part.type === "reasoning") {
            if (part.text.trim() !== "")
              group.push({ key, kind: "reasoning", part });
          } else if (part.name === "subagent" || part.name === "task") {
            push({ key: `tool:${part.id}`, kind: "agent", tool: part });
          } else if (part.name === "todowrite") {
            // opencode keeps the todo list out of the timeline.
          } else if (
            part.name === "question" &&
            part.state.status !== "error"
          ) {
            if (part.state.status === "completed")
              push({ key: `tool:${part.id}`, kind: "question", tool: part });
          } else if (!running || !isPending(part)) {
            // One at work is what the status line is about; it joins the
            // others when it is done.
            group.push({ key: `tool:${part.id}`, kind: "tool", tool: part });
          }
        });
        if (message.time.completed !== undefined)
          turn.completed = Math.max(
            turn.completed ?? 0,
            message.time.completed,
          );
        if (message.error?.type === ABORTED)
          push({ key: `${message.id}:stopped`, kind: "stopped" });
        else if (message.error !== undefined)
          error(`${message.id}:error`, message.error);
        break;
      case "synthetic":
        note(message.id, message.description ?? message.text);
        break;
      case "shell":
        note(message.id, `$ ${message.command}`);
        break;
      case "compaction":
        // While it runs, the status line says so.
        if (message.status === "completed")
          note(message.id, t`Context compacted`);
        else if (message.status === "failed") error(message.id, message.error);
        break;
      case "idle": {
        if (message.outcome === "succeeded") break;
        // Its last step says already what went wrong.
        const previous = messages[index - 1];
        if (previous?.type === "assistant" && previous.error !== undefined)
          break;
        if (message.outcome === "interrupted") {
          push({ key: message.id, kind: "stopped" });
          break;
        }
        error(
          message.id,
          message.error ?? { type: "", message: t`The reply failed.` },
        );
        break;
      }
      // Agent and model switches, skills and the rest have nothing to show.
      default:
        break;
    }
  });
  close();
  if (!running) endTurn();
  return out;
}

/**
 * Keep each group's key from one build of the rows to the next. A group is
 * keyed by its first item, which changes when an older page lands in front
 * of it (a long run of tool calls spans pages): a new key is a new row to
 * the list, which loses its place on the row it anchors to and lands
 * elsewhere. `seen` (item key → group key) carries the keys between builds,
 * so a group that gains items at either end keeps the key it first had.
 */
export function keepGroupKeys(
  rows: TranscriptRow[],
  seen: Map<string, string>,
): TranscriptRow[] {
  const used = new Set<string>();
  const out = rows.map((row) => {
    if (row.kind !== "group") return row;
    const earlier = row.items
      .map((item) => seen.get(item.key))
      .find((key) => key !== undefined && !used.has(key));
    const key = earlier ?? row.key;
    used.add(key);
    return key === row.key ? row : { ...row, key };
  });
  seen.clear();
  for (const row of out)
    if (row.kind === "group")
      for (const item of row.items) seen.set(item.key, row.key);
  return out;
}

function isSame(a: TranscriptRow, b: TranscriptRow): boolean {
  if (a.kind === "group" && b.kind === "group")
    return (
      a.items.length === b.items.length &&
      a.items.every((item, i) => {
        const other = b.items[i];
        return item.kind === "tool"
          ? other?.kind === "tool" && item.tool === other.tool
          : other?.kind === "reasoning" && item.part === other.part;
      })
    );
  if (a.kind === "user" && b.kind === "user")
    return (
      a.text === b.text &&
      a.created === b.created &&
      a.attachments.length === b.attachments.length
    );
  if (a.kind === "text" && b.kind === "text")
    return (
      a.text === b.text &&
      a.meta?.durationMs === b.meta?.durationMs &&
      a.meta?.model === b.meta?.model
    );
  if (a.kind === "agent" || a.kind === "question")
    return a.kind === b.kind && a.tool === b.tool;
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The rows, with each one that says what it said in the last build taken
 * from there: a view that renders by identity then only renders what
 * changed, not the whole transcript for each word that streams in.
 */
export function reuseRows(
  rows: TranscriptRow[],
  last: readonly TranscriptRow[],
): TranscriptRow[] {
  const byKey = new Map(last.map((row) => [row.key, row]));
  return rows.map((row) => {
    const before = byKey.get(row.key);
    return before !== undefined && isSame(before, row) ? before : row;
  });
}

/** Builds the rows again and again, each time from what the last one had. */
export function rowBuilder() {
  const groupKeys = new Map<string, string>();
  let last: TranscriptRow[] = [];
  return (messages: readonly SessionMessageInfo[], running: boolean) => {
    const rows = keepGroupKeys(rowsOf(messages, running), groupKeys);
    last = reuseRows(rows, last);
    return last;
  };
}

/** The line under a running turn, unless its text is streaming in. */
export type LiveStatus =
  | { kind: "retry"; attempt: number; at: number; reason: string }
  | { kind: "text"; text: string }
  | null;

/** `waiting`: a permission request or question that waits on the user. */
export function liveStatusOf(
  messages: readonly SessionMessageInfo[],
  waiting: "approval" | "answer" | null,
): LiveStatus {
  if (waiting === "approval")
    return { kind: "text", text: t`Waiting for your approval` };
  if (waiting === "answer")
    return { kind: "text", text: t`Waiting for your answer` };
  const last = messages.at(-1);
  if (last?.type === "compaction" && last.status === "running")
    return { kind: "text", text: t`Compacting context` };
  if (last?.type === "assistant") {
    if (last.retry !== undefined && last.content.length === 0) {
      const { attempt, at, error } = last.retry;
      return { kind: "retry", attempt, at, reason: error.message };
    }
    const part = last.content.at(-1);
    if (part?.type === "text" && part.text.trim() !== "") return null;
    if (part?.type === "reasoning" && part.time?.completed === undefined)
      return { kind: "text", text: t`Thinking` };
  }
  return { kind: "text", text: t`Working` };
}
