import { Trans, useLingui } from "@lingui/react/macro";
import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { useSelector } from "@tanstack/react-store";
import {
  formatModelRef,
  isSessionNotFoundError,
  type PromptParts,
  parseModelRef,
  type SessionInfo,
  visibleMessages,
} from "@thinkite/client";
import {
  useConnectionStatus,
  useForms,
  useIsRunning,
  useMessages,
  usePermissions,
  useQueued,
  useSession,
} from "@thinkite/client/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { ApprovalCard } from "@/components/chat/ApprovalCard";
import { ChatTitle, type ChatTitleHandle } from "@/components/chat/ChatTitle";
import { Composer, type SendInfo } from "@/components/chat/Composer";
import {
  type Draft,
  draftOf,
  type QueuedMessage,
} from "@/components/chat/composer-parts";
import { MessageQueue } from "@/components/chat/MessageQueue";
import { DEFAULT_VARIANT } from "@/components/chat/ModelPicker";
import { OpenIn } from "@/components/chat/OpenIn";
import { QuestionCard } from "@/components/chat/QuestionCard";
import { Transcript } from "@/components/chat/Transcript";
import type { Builtin } from "@/components/chat/use-suggestions";
import { BrowserPanel } from "@/components/panel/BrowserPanel";
import { DiffPanel } from "@/components/panel/DiffPanel";
import { InfoPanel } from "@/components/panel/InfoPanel";
import { type Surface, SurfaceToggle } from "@/components/panel/SurfaceToggle";
import { TerminalPanel } from "@/components/panel/TerminalPanel";
import { TopBar } from "@/components/TopBar";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";
import { Separator } from "@/components/ui/separator";
import { useIsMobile } from "@/hooks/use-mobile";
import { showBrowserPage } from "@/lib/browser";
import { client, chatsReady, chatStore } from "@/lib/client";
import { current, isHere } from "@/lib/computers";
import { draftTaken, handDraft, handedDrafts } from "@/lib/drafts";
import { useGitEvents } from "@/lib/git-events";
import { useDefaultModel } from "@/lib/models";
import { openSettings } from "@/lib/prefs";
import { openInBrowser } from "@/lib/servers";

// A chat: its messages, the composer below them, and a panel beside them.
//
// `$sessionId` is the service's `ses_*` id, as in the phone's routes. The
// loader waits for the first session list (a chat just started is in it
// already) and reads a session the list lacks; a stale link goes to the page
// that starts a chat. The page then reads the live row, so the title and
// what runs stay current.
export const Route = createFileRoute("/session/$sessionId")({
  loader: async ({ params }) => {
    await chatsReady.catch(() => {});
    if (
      chatStore.session.info.get()[params.sessionId] === undefined &&
      (await chatStore.loadSession(params.sessionId).catch(() => undefined)) ===
        undefined
    ) {
      throw redirect({ to: "/" });
    }
  },
  component: ChatRoute,
});

function ChatRoute() {
  const { sessionId } = Route.useParams();
  // Its own state per chat.
  return <Chat key={sessionId} sessionId={sessionId} />;
}

function Chat({ sessionId }: { sessionId: string }) {
  const session = useSession(chatStore, sessionId);
  const isMissing = useIsMissing(sessionId, session === undefined);
  if (session !== undefined) return <ChatPage session={session} />;
  // Deleted, or away until the read brings it back.
  return (
    <div className="flex h-svh flex-col">
      <TopBar />
      {isMissing && <ChatNotFound />}
    </div>
  );
}

function ChatNotFound() {
  const navigate = useNavigate();
  return (
    <Empty>
      <EmptyHeader>
        <EmptyTitle>
          <Trans>This chat no longer exists</Trans>
        </EmptyTitle>
        <EmptyDescription>
          <Trans>It was deleted, maybe from another app.</Trans>
        </EmptyDescription>
      </EmptyHeader>
      <Button
        size="sm"
        variant="outline"
        onClick={() => void navigate({ to: "/", replace: true })}
      >
        <Trans>New chat</Trans>
      </Button>
    </Empty>
  );
}

/**
 * Whether a chat that left the store is gone for good. A row can leave
 * because it was deleted from elsewhere, or because the store read its list
 * again, which holds the latest chats only: the service knows which, and a
 * chat still there comes back. While it can't be reached nothing is said; it
 * is asked again once the connection is back.
 */
function useIsMissing(sessionId: string, isAway: boolean): boolean {
  const isConnected = useConnectionStatus(chatStore) === "ready";
  const [isMissing, setMissing] = useState(false);
  useEffect(() => {
    if (!isAway || !isConnected) return;
    let isCurrent = true;
    client.getSession(sessionId).then(
      () => {
        if (isCurrent) void chatStore.loadSession(sessionId);
      },
      (err: unknown) => {
        if (!isCurrent) return;
        if (isSessionNotFoundError(err)) setMissing(true);
        else console.warn("[session] reload failed:", err);
      },
    );
    return () => {
      isCurrent = false;
    };
  }, [isAway, isConnected, sessionId]);
  return isMissing;
}

/** A finished turn counts as seen once its chat is on screen in the window
 *  in front: the dot in the list goes, on every client. */
function useMarkViewed({ id, time }: SessionInfo) {
  useEffect(() => {
    if (time.idle === undefined) return;
    const mark = () => {
      if (document.hasFocus()) chatStore.markViewed(id);
    };
    mark();
    window.addEventListener("focus", mark);
    return () => window.removeEventListener("focus", mark);
  }, [id, time.idle]);
}

/** The chat's model. A pick shows at once and goes to the service; its
 *  failure takes it back. */
function useChatModel(session: SessionInfo, onError: (err: unknown) => void) {
  const [picked, setPicked] = useState<{
    model: string;
    variant: string;
  } | null>(null);
  const own = session.model;
  const pinned =
    picked?.model ??
    (own !== undefined ? formatModelRef(own.providerID, own.id) : null);
  // One without a model runs on its folder's default.
  const fallback = useDefaultModel(
    pinned === null ? session.location.directory : null,
  );
  const model = pinned ?? fallback;
  const variant = picked?.variant ?? own?.variant ?? DEFAULT_VARIANT;
  const pick = (nextModel: string, nextVariant: string) => {
    if (nextModel === model && nextVariant === variant) return;
    const previous = picked;
    setPicked({ model: nextModel, variant: nextVariant });
    client
      .switchModel(session.id, {
        ...parseModelRef(nextModel),
        ...(nextVariant !== DEFAULT_VARIANT ? { variant: nextVariant } : {}),
      })
      .catch((err: unknown) => {
        setPicked(previous);
        onError(err);
      });
  };
  return { model, variant, pick };
}

/** The messages that wait for the turn to end, as drafts. */
function useQueue(sessionId: string): QueuedMessage[] {
  const messages = useMessages(chatStore, sessionId);
  const ids = useQueued(chatStore, sessionId);
  return useMemo(
    () =>
      ids.flatMap((id) => {
        const message = messages.find((m) => m.id === id);
        return message?.type === "user" ? [{ id, ...draftOf(message) }] : [];
      }),
    // The rows change with every word that streams in, waiting ones never.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ids],
  );
}

// What each chat's panel shows, for this run of the app.
const surfaces = new Map<string, Surface | null>();
let panelWidth = 340;

function ChatPage({ session }: { session: SessionInfo }) {
  const { t } = useLingui();
  const { id: sessionId } = session;
  const { directory } = session.location;
  const navigate = useNavigate();
  const isRunning = useIsRunning(chatStore, sessionId);
  const isMobile = useIsMobile();
  // Keeps the panel's changes current.
  useGitEvents(directory);
  useMarkViewed(session);

  const [error, setError] = useState<string | null>(null);
  const fail = (err: unknown) =>
    setError(err instanceof Error ? err.message : String(err));
  const { model, variant, pick } = useChatModel(session, fail);

  // ---- what is in the composer ----

  const [draft, setDraft] = useState<Draft>();
  const handed = useSelector(handedDrafts, (all) => all[sessionId]);
  const [lastHanded, setLastHanded] = useState<typeof handed>();
  if (handed !== undefined && handed !== lastHanded) {
    setLastHanded(handed);
    setDraft(handed.draft);
    setError(handed.error ?? null);
  }
  useEffect(() => {
    if (handed !== undefined) draftTaken(sessionId);
  }, [handed, sessionId]);

  const queue = useQueue(sessionId);
  const [editingId, setEditing] = useState<string>();
  // Gone from the queue: the agent has it, or it was taken back elsewhere.
  const editing = queue.find((q) => q.id === editingId);

  const send = async (
    text: string,
    parts: PromptParts,
    { isNow }: SendInfo,
  ) => {
    setError(null);
    if (editing !== undefined) {
      // There is no changing one: the new text goes to the queue's end.
      await chatStore.withdraw(sessionId, editing.id);
      setEditing(undefined);
    }
    await chatStore.prompt(sessionId, text, {
      ...parts,
      delivery: isRunning && !isNow ? "queue" : "steer",
    });
  };

  // ---- what can be done to the messages ----

  const draftBefore = (messageId: string): Draft | undefined => {
    const message = chatStore.session.message
      .get()
      [sessionId]?.find((m) => m.id === messageId);
    return message?.type === "user" ? draftOf(message) : undefined;
  };
  const undo = (messageId: string) => {
    const before = draftBefore(messageId);
    chatStore.revert(sessionId, messageId).then(() => {
      if (before !== undefined) handDraft(sessionId, before);
    }, fail);
  };
  const restore = () => {
    chatStore.unrevert(sessionId).catch(fail);
  };
  /** A new chat with what came before the message, or with all of it. */
  const fork = (messageId?: string) => {
    const before = messageId !== undefined ? draftBefore(messageId) : undefined;
    chatStore.fork(sessionId, messageId).then((forked) => {
      if (before !== undefined) handDraft(forked.id, before);
      void navigate({
        to: "/session/$sessionId",
        params: { sessionId: forked.id },
      });
    }, fail);
  };

  const history = () =>
    visibleMessages(
      chatStore.session.message.get()[sessionId] ?? [],
      session.revert,
    )
      .flatMap((m) => (m.type === "user" ? [draftOf(m)] : []))
      .reverse();

  const title = useRef<ChatTitleHandle>(null);
  const builtins: Builtin[] = [
    {
      name: "new",
      description: t`Start a new chat`,
      run: () => void navigate({ to: "/" }),
    },
    {
      name: "compact",
      description: t`Summarize the chat to free up context`,
      run: () => void client.compact(sessionId).catch(fail),
    },
    {
      name: "undo",
      description: t`Undo the last message`,
      run: () => {
        // The last one still showing: again and again walks back.
        const last = visibleMessages(
          chatStore.session.message.get()[sessionId] ?? [],
          session.revert,
        ).findLast((m) => m.type === "user");
        if (last !== undefined) undo(last.id);
      },
    },
    {
      name: "redo",
      description: t`Bring back undone messages`,
      run: () => {
        if (session.revert !== undefined) restore();
      },
    },
    {
      name: "fork",
      description: t`Continue in a copy of this chat`,
      run: () => fork(),
    },
    {
      name: "rename",
      description: t`Rename this chat`,
      run: () => title.current?.rename(),
    },
    {
      name: "terminal",
      description: t`Open the terminal`,
      run: () => show("terminal"),
    },
  ];

  // ---- what waits for the user, in the composer's place ----

  const permission = usePermissions(chatStore, sessionId)[0];
  const form = useForms(chatStore, sessionId)[0];
  const waiting =
    permission !== undefined
      ? "approval"
      : form !== undefined
        ? "answer"
        : null;

  // ---- the panel ----

  const [surface, setSurface] = useState<Surface | null>(() => {
    const known = surfaces.get(sessionId);
    // On a phone the panel covers the chat.
    return known !== undefined ? known : isMobile ? null : "info";
  });
  const show = (next: Surface | null) => {
    setSurface(next);
    surfaces.set(sessionId, next);
  };
  // Shows a page in the panel's browser. Without a browser connected to it,
  // the page opens in the user's own.
  const openPage = (url: string) => {
    if (isHere && showBrowserPage(url)) show("browser");
    else openInBrowser(url).catch(fail);
  };
  // A web link in a reply opens in the panel's browser, in the tab already
  // at it or a tab of its own.
  const openLink = (href: string) => {
    if (!/^https?:\/\//i.test(href)) return false;
    if (!isHere || !showBrowserPage(href, "url")) return false;
    show("browser");
    return true;
  };
  const panel = surface !== null && (
    <Panel
      session={session}
      isRunning={isRunning}
      surface={surface}
      onShow={show}
      onOpenPage={openPage}
    />
  );

  return (
    <div className="flex h-svh flex-col">
      <TopBar className="border-b">
        <ChatTitle ref={title} session={session} />
        {isHere && (
          <div className="flex items-center gap-2 max-md:hidden">
            <OpenIn directory={directory} />
            <Separator
              orientation="vertical"
              className="my-auto data-vertical:h-4"
            />
          </div>
        )}
        <SurfaceToggle value={surface} onChange={show} />
      </TopBar>
      <ResizablePanelGroup className="relative min-h-0 flex-1">
        <ResizablePanel id="chat" minSize={360} className="flex flex-col">
          <Transcript
            sessionId={sessionId}
            waiting={waiting}
            onUndo={undo}
            onRestore={restore}
            onFork={fork}
            onOpenSettings={() =>
              openSettings("devices", {
                computer: current.id,
                part: "models",
              })
            }
            onOpenLink={openLink}
          />
          <Composer
            hidden={waiting !== null}
            directory={directory}
            isRunning={isRunning}
            model={model}
            variant={variant}
            onModel={pick}
            draft={draft}
            editing={editing}
            error={error}
            builtins={builtins}
            history={history}
            onSend={send}
            onCommand={(name, args, parts) => {
              setError(null);
              return chatStore.command(sessionId, name, args, parts);
            }}
            onCancelEdit={() => setEditing(undefined)}
            onStop={() => void client.interrupt(sessionId).catch(fail)}
          >
            {queue.length > 0 && (
              <MessageQueue
                queue={queue}
                editing={editing?.id}
                onEdit={setEditing}
                onSendNow={(id) =>
                  void chatStore.sendNow(sessionId, id).catch(fail)
                }
                onRemove={(id) =>
                  void chatStore.withdraw(sessionId, id).catch(fail)
                }
              />
            )}
          </Composer>
          {permission !== undefined ? (
            <ApprovalCard key={permission.id} request={permission} />
          ) : (
            form !== undefined && <QuestionCard key={form.id} form={form} />
          )}
        </ResizablePanel>
        {panel &&
          (isMobile ? (
            // No room beside the chat: over it.
            <div className="absolute inset-0 z-10 bg-background">{panel}</div>
          ) : (
            <>
              <ResizableHandle aria-label={t`Resize panel`} />
              <ResizablePanel
                id="panel"
                defaultSize={panelWidth}
                minSize={300}
                groupResizeBehavior="preserve-pixel-size"
                onResize={({ inPixels }) => {
                  panelWidth = inPixels;
                }}
              >
                {panel}
              </ResizablePanel>
            </>
          ))}
      </ResizablePanelGroup>
    </div>
  );
}

function Panel({
  session,
  isRunning,
  surface,
  onShow,
  onOpenPage,
}: {
  session: SessionInfo;
  isRunning: boolean;
  surface: Surface;
  onShow: (surface: Surface) => void;
  onOpenPage: (url: string) => void;
}) {
  const { directory } = session.location;
  switch (surface) {
    case "info":
      return (
        <InfoPanel
          session={session}
          isRunning={isRunning}
          onOpenDiff={() => onShow("diff")}
          onOpenPage={onOpenPage}
        />
      );
    // Closed and opened again, a terminal draws what it has printed anew.
    case "terminal":
      return <TerminalPanel sessionId={session.id} />;
    case "browser":
      return <BrowserPanel directory={directory} />;
    case "diff":
      return <DiffPanel directory={directory} />;
  }
}
