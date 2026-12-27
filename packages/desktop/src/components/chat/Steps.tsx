import { toolDiffs, toolImages, toolOutput } from "@thinkite/oc-client";
import { useMessages, usePaging } from "@thinkite/oc-client/react";
import {
  BotIcon,
  FileTextIcon,
  GlobeIcon,
  PencilIcon,
  SearchIcon,
  SparklesIcon,
  TerminalIcon,
  WrenchIcon,
} from "lucide-react";
import { Fragment, type ReactNode, useEffect, useMemo } from "react";
import {
  CodeBlock,
  CodeBlockContent,
  CodeBlockLine,
} from "@/components/ui/code-block";
import { Spinner } from "@/components/ui/spinner";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@/components/ui/trace";
import { ocStore } from "@/lib/oc";
import { ImagePreview } from "./ImagePreview";
import { Markdown } from "./Markdown";
import {
  agentSessionOf,
  answersOf,
  executeCode,
  type GroupItem,
  groupLabel,
  isFailed,
  isPending,
  type ReasoningPart,
  rowsOf,
  type ToolPart,
  toolLine,
} from "./transcript-rows";

function Output({ children }: { children: string }) {
  return (
    <CodeBlock size="sm">
      <CodeBlockContent wrap className="max-h-64">
        {children}
      </CodeBlockContent>
    </CodeBlock>
  );
}

const LINE_VARIANT = { "+": "added", "-": "removed" } as const;

/** A patch without its file header, which the line above names. */
function Diff({ patch }: { patch: string }) {
  const lines = patch.replace(/\n$/, "").split("\n");
  const first = lines.findIndex((l) => l.startsWith("@@"));
  return (
    <CodeBlock size="sm">
      <CodeBlockContent className="max-h-96">
        {lines.slice(first + 1).map((line, i) =>
          line.startsWith("@@") ? (
            <CodeBlockLine key={i}>⋯</CodeBlockLine>
          ) : (
            <CodeBlockLine
              key={i}
              variant={LINE_VARIANT[line[0] as keyof typeof LINE_VARIANT]}
            >
              {line.slice(1)}
            </CodeBlockLine>
          ),
        )}
      </CodeBlockContent>
    </CodeBlock>
  );
}

const ICONS = {
  file: FileTextIcon,
  search: SearchIcon,
  shell: TerminalIcon,
  edit: PencilIcon,
  web: GlobeIcon,
  skill: SparklesIcon,
  tool: WrenchIcon,
};

/** What a call's line opens to: its script, changes, pictures and output, or
 *  why it failed. */
function detailOf(tool: ToolPart): ReactNode[] {
  const out: ReactNode[] = [];
  const code = tool.name === "execute" ? executeCode(tool) : "";
  if (code !== "") out.push(<Output key="code">{code}</Output>);
  if (tool.state.status === "error") {
    out.push(<Output key="error">{tool.state.error.message}</Output>);
    return out;
  }
  const diffs = toolDiffs(tool);
  for (const d of diffs) out.push(<Diff key={d.file} patch={d.patch} />);
  if (diffs.length > 0) return out;
  const images = toolImages(tool);
  images.forEach((image, i) => {
    const name = image.name?.split("/").pop() ?? "Image";
    out.push(
      <ImagePreview key={`image:${i}`} src={image.uri} name={name}>
        <button
          type="button"
          className="w-fit cursor-zoom-in overflow-hidden rounded-xl border outline-none focus-visible:ring-3 focus-visible:ring-ring/30"
        >
          <img src={image.uri} alt={name} className="max-h-48" />
        </button>
      </ImagePreview>,
    );
  });
  // Reading a picture only says it was read.
  const output =
    images.length > 0 && tool.name === "read" ? "" : toolOutput(tool);
  if (output !== "") out.push(<Output key="output">{output}</Output>);
  return out;
}

function ToolRow({ tool }: { tool: ToolPart }) {
  const { icon, title, detail } = toolLine(tool);
  const Icon = ICONS[icon];
  const failed = isFailed(tool);
  const status = failed ? "error" : isPending(tool) ? "running" : undefined;
  const line = (
    <TraceLine {...(status ? { status } : {})}>
      <TraceIcon>
        <Icon />
      </TraceIcon>
      <TraceTitle>{title}</TraceTitle>
      {(detail !== undefined || failed) && (
        <TraceDescription className={failed ? "text-inherit" : undefined}>
          {detail ?? "Failed"}
        </TraceDescription>
      )}
    </TraceLine>
  );
  const content = detailOf(tool);
  if (content.length === 0) return line;
  return (
    <TraceCollapsible>
      <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
      <TraceCollapsibleContent className="flex flex-col gap-2">
        {content}
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

function ThoughtRow({ part }: { part: ReasoningPart }) {
  return (
    <TraceCollapsible>
      <TraceCollapsibleTrigger>
        <TraceLine>
          <TraceTitle>Thought</TraceTitle>
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent className="text-sm whitespace-pre-wrap">
        {part.text}
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

const StepRow = ({ item }: { item: GroupItem }) =>
  item.kind === "tool" ? (
    <ToolRow tool={item.tool} />
  ) : (
    <ThoughtRow part={item.part} />
  );

/** A run of tool calls and thinking, summed up in a line that opens to
 *  them. */
export function StepGroup({ items }: { items: GroupItem[] }) {
  const [only] = items;
  if (items.length === 1 && only?.kind === "reasoning")
    return <ThoughtRow part={only.part} />;
  return (
    <TraceCollapsible>
      <TraceCollapsibleTrigger>
        <TraceLine>
          <TraceTitle>{groupLabel(items)}</TraceTitle>
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
        <Trace>
          {items.map((item) => (
            <StepRow key={item.key} item={item} />
          ))}
        </Trace>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

/** What the user was asked, with the answers. */
export function Answers({ tool }: { tool: ToolPart }) {
  return (
    <dl className="flex flex-col gap-2 text-sm">
      {answersOf(tool).map(({ question, answer }, i) => (
        <div key={i}>
          <dt className="text-muted-foreground">{question}</dt>
          <dd>{answer}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The steps of a subagent, read when its line is opened and live from then
 *  on. Its prompt is left out: the agent wrote it, not the user. */
function SubagentSteps({ sessionId }: { sessionId: string }) {
  useEffect(() => {
    // Its row first, so the store knows whose subagent it is.
    void ocStore
      .loadSession(sessionId)
      .then(() => ocStore.open(sessionId))
      .catch((err) => console.warn("[subagent] read failed:", err));
  }, [sessionId]);
  const messages = useMessages(ocStore, sessionId);
  const { hydrated } = usePaging(ocStore, sessionId);
  const rows = useMemo(() => rowsOf(messages, true), [messages]);
  if (!hydrated) return <Spinner />;
  return rows.map((row) => (
    <Fragment key={row.key}>
      {row.kind === "text" ? (
        <Markdown>{row.text}</Markdown>
      ) : row.kind === "group" ? (
        <Trace>
          {row.items.map((item) => (
            <StepRow key={item.key} item={item} />
          ))}
        </Trace>
      ) : row.kind === "agent" ? (
        <SubagentRow tool={row.tool} />
      ) : row.kind === "question" ? (
        <Answers tool={row.tool} />
      ) : row.kind === "error" ? (
        <p className="text-destructive">{row.text}</p>
      ) : row.kind === "stopped" ? (
        <p className="text-muted-foreground">Stopped</p>
      ) : null}
    </Fragment>
  ));
}

/** A subagent's run: what it was asked, opening to what it does. */
export function SubagentRow({ tool }: { tool: ToolPart }) {
  const { description } = (tool.state.input ?? {}) as { description?: string };
  const sessionId = agentSessionOf(tool);
  const failed = tool.state.status === "error";
  const line = (
    <TraceLine
      {...(failed
        ? { status: "error" as const }
        : isPending(tool)
          ? { status: "running" as const }
          : {})}
    >
      <TraceIcon>
        <BotIcon />
      </TraceIcon>
      <TraceTitle>
        {description ? `Subtask: ${description}` : "Subtask"}
      </TraceTitle>
      {failed && (
        <TraceDescription className="text-inherit">Failed</TraceDescription>
      )}
    </TraceLine>
  );
  if (sessionId === undefined && tool.state.status !== "error") return line;
  return (
    <TraceCollapsible>
      <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
      <TraceCollapsibleContent className="flex flex-col gap-3 text-sm">
        {sessionId !== undefined && <SubagentSteps sessionId={sessionId} />}
        {tool.state.status === "error" && (
          <Output>{tool.state.error.message}</Output>
        )}
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}
