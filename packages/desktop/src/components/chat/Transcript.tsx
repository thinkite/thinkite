import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { variantLabel, visibleMessages } from "@thinkite/client";
import {
  useIsRunning,
  useMessages,
  usePaging,
  useQueued,
  useSession,
} from "@thinkite/client/react";
import { SplitIcon, Undo2Icon } from "lucide-react";
import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ErrorLine } from "@/components/ErrorLine";
import { AttachmentGroup } from "@/components/ui/attachment";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { Button } from "@/components/ui/button";
import { Marker, MarkerContent } from "@/components/ui/marker";
import {
  Message,
  MessageContent,
  MessageFooter,
} from "@/components/ui/message";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import { TraceDescription, TraceLine, TraceTitle } from "@/components/ui/trace";
import { chatStore } from "@/lib/client";
import { modelName, useModels } from "@/lib/models";
import { EarlierMessages } from "./EarlierMessages";
import { FileCard } from "./FileCard";
import { Markdown } from "./Markdown";
import { CopyAction, MessageAction } from "./MessageAction";
import { Answers, StepGroup, SubagentRow } from "./Steps";
import {
  duration,
  type LiveStatus,
  liveStatusOf,
  type ReplyMeta,
  rowBuilder,
  type TranscriptRow,
} from "./transcript-rows";

export interface TranscriptActions {
  /** Rewind to just before this message. */
  onUndo: (messageId: string) => void;
  /** Bring back what was undone. */
  onRestore: () => void;
  /** A new chat with what came before this message. */
  onFork: (messageId: string) => void;
  onOpenSettings: () => void;
  /** Whether the app shows the link itself. */
  onOpenLink: (href: string) => boolean;
}

/** The line under a reply: copy, the model, its effort, the time it took. */
function ReplyLine({ text, meta }: { text: string; meta: ReplyMeta }) {
  const { t } = useLingui();
  const models = useModels();
  const { variant } = meta.model;
  return (
    <MessageFooter className="-ml-1.5 px-0">
      <CopyAction label={t`Copy reply`} text={text} />
      <span className="truncate">{modelName(models, meta.model)}</span>
      {variant !== undefined && variant !== "default" && (
        // No room for it on a phone.
        <span className="shrink-0 whitespace-pre max-md:hidden">
          {" · "}
          {variantLabel(variant)}
        </span>
      )}
      {meta.durationMs !== undefined && (
        <span className="shrink-0 whitespace-pre tabular-nums">
          {" · "}
          {duration(meta.durationMs)}
        </span>
      )}
    </MessageFooter>
  );
}

const SENT_AT: Intl.DateTimeFormatOptions = {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
};

function Prompt({
  row,
  isBusy,
  actions,
}: {
  row: Extract<TranscriptRow, { kind: "user" }>;
  isBusy: boolean;
  actions: TranscriptActions;
}) {
  const { t, i18n } = useLingui();
  return (
    <Message align="end">
      <MessageContent className="gap-1">
        {row.attachments.length > 0 && (
          <AttachmentGroup className="ml-auto max-w-full">
            {row.attachments.map((file, i) => (
              <FileCard
                // Files never change once sent.
                key={i}
                name={file.name}
                image={file.mime.startsWith("image/") ? file.src : undefined}
              />
            ))}
          </AttachmentGroup>
        )}
        {row.text !== "" && (
          <Bubble align="end" variant="muted">
            <BubbleContent className="whitespace-pre-wrap">
              {row.text}
            </BubbleContent>
          </Bubble>
        )}
        {/* Shown on hover, its room always kept. */}
        <MessageFooter className="px-1 opacity-0 transition-opacity group-hover/message:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100">
          {row.text !== "" && (
            <CopyAction label={t`Copy message`} text={row.text} />
          )}
          <MessageAction
            label={t`Fork from here`}
            disabled={isBusy}
            onClick={() => actions.onFork(row.messageId)}
          >
            <SplitIcon />
          </MessageAction>
          <MessageAction
            label={t`Undo`}
            disabled={isBusy}
            onClick={() => actions.onUndo(row.messageId)}
          >
            <Undo2Icon />
          </MessageAction>
          <time
            dateTime={new Date(row.created).toISOString()}
            className="ml-1.5"
          >
            {new Date(row.created).toLocaleString(i18n.locale, SENT_AT)}
          </time>
        </MessageFooter>
      </MessageContent>
    </Message>
  );
}

function rowContent(
  row: TranscriptRow,
  directory: string | undefined,
  isStreaming: boolean,
  isBusy: boolean,
  actions: TranscriptActions,
) {
  switch (row.kind) {
    case "user":
      return <Prompt row={row} isBusy={isBusy} actions={actions} />;
    case "text":
      return (
        <Message>
          <MessageContent className="gap-4">
            <Markdown
              streaming={isStreaming}
              directory={directory}
              onOpenLink={actions.onOpenLink}
            >
              {row.text}
            </Markdown>
            {row.meta !== undefined && (
              <ReplyLine text={row.text} meta={row.meta} />
            )}
          </MessageContent>
        </Message>
      );
    case "group":
      return <StepGroup items={row.items} />;
    case "agent":
      return <SubagentRow tool={row.tool} />;
    case "question":
      return <Answers tool={row.tool} />;
    case "note":
      return (
        <Marker variant="separator">
          <MarkerContent>{row.text}</MarkerContent>
        </Marker>
      );
    case "stopped":
      return (
        <p className="text-sm text-muted-foreground">
          <Trans>Stopped</Trans>
        </p>
      );
    case "error":
      return (
        <ErrorLine message={row.text}>
          {row.isAuth && (
            <Button
              size="xs"
              variant="outline"
              onClick={actions.onOpenSettings}
            >
              <Trans>Open Settings</Trans>
            </Button>
          )}
        </ErrorLine>
      );
  }
}

/** Renders again only when its own row changes: see `reuseRows`. */
const Row = memo(function Row({
  row,
  directory,
  isTurn,
  isStreaming,
  isBusy,
  actions,
}: {
  row: TranscriptRow;
  directory: string | undefined;
  /** The message the last turn began with. */
  isTurn: boolean;
  isStreaming: boolean;
  isBusy: boolean;
  actions: TranscriptActions;
}) {
  return (
    <MessageScrollerItem
      messageId={row.key}
      // Only that one: the list scrolls to the first one it has not seen,
      // which would be any message from an earlier page (0.3.1).
      scrollAnchor={isTurn}
      // An item cuts off what sticks out of it: room for focus rings and
      // the icon buttons.
      className={
        row.kind === "user" ? "-mx-2 px-2 not-first:pt-4" : "-mx-2 px-2"
      }
    >
      {rowContent(row, directory, isStreaming, isBusy, actions)}
    </MessageScrollerItem>
  );
});

function RetryLine({
  status: { attempt, at, reason },
}: {
  status: Extract<LiveStatus, { kind: "retry" }>;
}) {
  const { t } = useLingui();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.ceil((at - now) / 1000);
  return (
    <TraceLine status="running">
      <TraceTitle className="shrink-0">
        {seconds > 0 ? t`Retrying in ${seconds}s` : t`Retrying`}
      </TraceTitle>
      <TraceDescription className="min-w-0 shrink truncate">
        <Trans>Attempt {attempt}</Trans> · {reason}
      </TraceDescription>
    </TraceLine>
  );
}

/** The handlers of the last render behind functions that never change, so
 *  they don't make every row render. */
function useStableActions(actions: TranscriptActions): TranscriptActions {
  const latest = useRef(actions);
  useLayoutEffect(() => {
    latest.current = actions;
  });
  return useMemo(
    () => ({
      onUndo: (id) => latest.current.onUndo(id),
      onRestore: () => latest.current.onRestore(),
      onFork: (id) => latest.current.onFork(id),
      onOpenSettings: () => latest.current.onOpenSettings(),
      onOpenLink: (href) => latest.current.onOpenLink(href),
    }),
    [],
  );
}

/** A chat's messages, following the reply as it streams in. */
export function Transcript({
  sessionId,
  waiting,
  ...handlers
}: TranscriptActions & {
  sessionId: string;
  /** What a card below waits for. */
  waiting: "approval" | "answer" | null;
}) {
  const { t, i18n } = useLingui();
  const all = useMessages(chatStore, sessionId);
  const queued = useQueued(chatStore, sessionId);
  const paging = usePaging(chatStore, sessionId);
  const isRunning = useIsRunning(chatStore, sessionId);
  const session = useSession(chatStore, sessionId);
  const revert = session?.revert;
  const actions = useStableActions(handlers);
  useEffect(() => {
    void chatStore.open(sessionId);
  }, [sessionId]);

  // What was undone goes away; what waits its turn shows in the composer.
  const sent = useMemo(
    () => all.filter((m) => !queued.includes(m.id)),
    [all, queued],
  );
  const messages = useMemo(() => visibleMessages(sent, revert), [sent, revert]);
  const undone = useMemo(
    () =>
      sent.filter((m) => m.type === "user").length -
      messages.filter((m) => m.type === "user").length,
    [sent, messages],
  );
  const [build] = useState(rowBuilder);
  const rows = useMemo(
    () => build(messages, isRunning),
    // Notes and errors are rows in the language at hand.
    // oxlint-disable-next-line react/exhaustive-deps
    [build, messages, isRunning, i18n.locale],
  );
  const status = isRunning ? liveStatusOf(messages, waiting) : null;

  // A page can hold the end of one long turn: read on until there is
  // something to read from the start, and place the list once.
  const hasOlder = paging.cursor !== undefined;
  const isFilling =
    hasOlder && rows.filter((row) => row.kind === "user").length < 2;
  useEffect(() => {
    if (paging.hydrated && isFilling && !paging.loadingOlder)
      void chatStore.loadOlder(sessionId);
  }, [paging.hydrated, paging.loadingOlder, isFilling, sessionId]);

  // Opening the steps of a turn is to read them, so the list stays where it
  // is, and follows the end again from the next message on.
  const turn = rows.findLast((row) => row.kind === "user")?.key;
  const [readingIn, setReadingIn] = useState<string>();
  const isReading = turn !== undefined && readingIn === turn;

  if (rows.length + undone === 0 || isFilling)
    return <div className="min-h-0 flex-1" />;
  return (
    <MessageScrollerProvider autoScroll={!isReading}>
      <MessageScroller className="min-h-0 flex-1">
        <MessageScrollerViewport>
          {/* Outside the content: from its first child the list tells
              whether messages were added above. */}
          {hasOlder && (
            <EarlierMessages
              key={rows[0]?.key}
              onLoad={() => void chatStore.loadOlder(sessionId)}
            />
          )}
          <MessageScrollerContent
            className="mx-auto w-full max-w-3xl gap-4 px-6 py-4"
            onClickCapture={(e) => {
              if (
                e.target instanceof Element &&
                e.target.closest("[data-slot=trace-collapsible-trigger]")
              )
                setReadingIn(turn);
            }}
          >
            {rows.map((row, i) => (
              <Row
                key={row.key}
                row={row}
                directory={session?.location.directory}
                isTurn={row.key === turn}
                isStreaming={isRunning && i === rows.length - 1}
                isBusy={isRunning}
                actions={actions}
              />
            ))}
            {status !== null && (
              <MessageScrollerItem
                key="status"
                messageId="status"
                className="-mx-2 px-2"
              >
                {status.kind === "retry" ? (
                  <RetryLine status={status} />
                ) : (
                  <TraceLine status="running">
                    <TraceTitle>{status.text}</TraceTitle>
                  </TraceLine>
                )}
              </MessageScrollerItem>
            )}
            {undone > 0 && (
              <Marker variant="separator">
                <MarkerContent className="inline-flex items-center gap-2">
                  <Plural
                    value={undone}
                    one="# message undone"
                    other="# messages undone"
                  />
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={actions.onRestore}
                  >
                    <Trans>Restore</Trans>
                  </Button>
                </MarkerContent>
              </Marker>
            )}
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <MessageScrollerButton
          aria-label={t`Scroll to bottom`}
          onClick={() => setReadingIn(undefined)}
        />
      </MessageScroller>
    </MessageScrollerProvider>
  );
}
