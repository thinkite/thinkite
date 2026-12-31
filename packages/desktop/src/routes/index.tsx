import { Trans } from "@lingui/react/macro";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useSelector } from "@tanstack/react-store";
import { parseModelRef } from "@thinkite/client";
import { useLastUsedModel } from "@thinkite/client/react";
import { useEffect, useState } from "react";
import { Composer } from "@/components/chat/Composer";
import type { Draft } from "@/components/chat/composer-parts";
import { DEFAULT_VARIANT } from "@/components/chat/ModelPicker";
import { ProjectTray } from "@/components/home/ProjectTray";
import { ThinkiteMark } from "@/components/ThinkiteMark";
import { TopBar } from "@/components/TopBar";
import {
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { chatStore } from "@/lib/client";
import { draftTaken, handDraft, handedDrafts, NEW_CHAT } from "@/lib/drafts";
import { useDefaultModel } from "@/lib/models";
import { useProject } from "@/lib/projects";

// The page that starts a chat. Nothing exists on the service until the first
// message: sending creates the chat, shows the message at once and opens it.
export const Route = createFileRoute("/")({
  component: NewChat,
});

const messageOf = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

function NewChat() {
  const navigate = useNavigate();
  const project = useProject();
  const { directory } = project;
  // Without a pick, the last used model, else the folder's default: what
  // the store gives the new chat.
  const [picked, setPicked] = useState<{
    model: string;
    variant: string;
  } | null>(null);
  const lastUsed = useLastUsedModel(chatStore);
  const lastVariant = useSelector(chatStore.lastUsedModel, (m) => m?.variant);
  const defaultModel = useDefaultModel(lastUsed === null ? directory : null);
  const model = picked?.model ?? lastUsed ?? defaultModel;
  const variant =
    picked?.variant ??
    (lastUsed !== null ? (lastVariant ?? DEFAULT_VARIANT) : DEFAULT_VARIANT);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>();
  const handed = useSelector(handedDrafts, (all) => all[NEW_CHAT]);
  const [lastHanded, setLastHanded] = useState<typeof handed>();
  if (handed !== undefined && handed !== lastHanded) {
    setLastHanded(handed);
    setDraft(handed.draft);
  }
  useEffect(() => {
    if (handed !== undefined) draftTaken(NEW_CHAT);
  }, [handed]);

  // Rejects while there is no chat yet; after that the message, if it could
  // not be sent, waits in the chat's composer.
  async function start(
    first: (sessionID: string) => Promise<unknown>,
    unsent: Draft,
  ) {
    if (directory === null) return;
    setError(null);
    project.pick(directory);
    const session = await chatStore.createSession({
      directory,
      ...(picked !== null
        ? {
            model: {
              ...parseModelRef(picked.model),
              ...(picked.variant !== DEFAULT_VARIANT
                ? { variant: picked.variant }
                : {}),
            },
          }
        : {}),
    });
    first(session.id).catch((err: unknown) =>
      handDraft(session.id, unsent, messageOf(err)),
    );
    await navigate({
      to: "/session/$sessionId",
      params: { sessionId: session.id },
    });
  }

  return (
    <div className="flex h-svh flex-col">
      <TopBar />
      <Empty>
        <EmptyHeader>
          <EmptyMedia>
            <ThinkiteMark className="size-12" />
          </EmptyMedia>
          <EmptyTitle className="text-2xl">
            <Trans>What should we build?</Trans>
          </EmptyTitle>
        </EmptyHeader>
      </Empty>
      <Composer
        directory={directory}
        model={model}
        variant={variant}
        onModel={(ref, next) => setPicked({ model: ref, variant: next })}
        draft={draft}
        error={error}
        onSend={(text, parts, { draft }) =>
          start((id) => chatStore.prompt(id, text, parts), draft)
        }
        onCommand={(name, args, parts, { draft }) =>
          start((id) => chatStore.command(id, name, args, parts), draft)
        }
      >
        <ProjectTray
          directory={directory}
          home={project.home}
          recent={project.recent}
          onPick={project.pick}
        />
      </Composer>
    </div>
  );
}
