import type { usePermissions } from "@thinkite/client/react";
import { useReplying } from "@thinkite/client/react";
import {
  FolderOpenIcon,
  GlobeIcon,
  type LucideIcon,
  TerminalIcon,
  WrenchIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ErrorLine } from "@/components/ErrorLine";
import { Button } from "@/components/ui/button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { Kbd } from "@/components/ui/kbd";
import { chatStore } from "@/lib/client";

type PermissionRequest = ReturnType<typeof usePermissions>[number];

const MAX_SHOWN = 6;
/** Keys don't count at first: the user may be typing. */
const GRACE_MS = 500;

function questionOf({ action, resources }: PermissionRequest): {
  icon: LucideIcon;
  title: string;
} {
  const these = (one: string, more: string) =>
    resources.length > 1 ? more : one;
  switch (action) {
    case "shell":
      return {
        icon: TerminalIcon,
        title: these("Run this command?", "Run these commands?"),
      };
    case "read":
      return {
        icon: FolderOpenIcon,
        title: these("Read this file?", "Read these files?"),
      };
    case "edit":
      return {
        icon: FolderOpenIcon,
        title: these("Edit this file?", "Edit these files?"),
      };
    case "external_directory":
      return {
        icon: FolderOpenIcon,
        title: "Use files outside the project?",
      };
    case "webfetch":
      return { icon: GlobeIcon, title: "Open this page?" };
    case "websearch":
      return { icon: GlobeIcon, title: "Search the web?" };
    default:
      return { icon: WrenchIcon, title: `Use ${action}?` };
  }
}

/** Something the agent may only do with the user's word. ↩ allows it, Esc
 *  rejects it. */
export function ApprovalCard({ request }: { request: PermissionRequest }) {
  const card = useRef<HTMLDivElement>(null);
  const readyAt = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const isReplying = useReplying(chatStore, request.id);
  const { icon: Icon, title } = questionOf(request);
  // "*": anything, which the title says.
  const shown = request.resources.filter((r) => r !== "*");

  useEffect(() => {
    readyAt.current = performance.now() + GRACE_MS;
    // The keys need the focus, but not away from a terminal or a field the
    // user is in.
    const at = document.activeElement;
    if (!at?.matches("input, textarea") || !at.checkVisibility())
      card.current?.focus();
  }, []);

  const reply = (decision: "once" | "reject") => {
    if (isReplying) return;
    setError(null);
    chatStore.replyPermission(request, decision).catch((err: unknown) => {
      console.warn("[approval] answer failed:", err);
      setError("Couldn't send your answer. Try again.");
    });
  };

  return (
    // It answers to keys, and the buttons inside do the rest.
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      ref={card}
      role="group"
      aria-label={title}
      tabIndex={-1}
      className="mx-auto flex w-full max-w-3xl flex-col gap-2 p-4 outline-none"
      onKeyDown={(e) => {
        if (e.timeStamp < readyAt.current) return;
        if (e.key === "Escape") reply("reject");
        // On a button, Enter presses that button.
        if (e.key === "Enter" && e.target === card.current) reply("once");
      }}
    >
      {error !== null && <ErrorLine message={error} />}
      <Item variant="outline" size="sm">
        <ItemMedia variant="icon">
          <Icon />
        </ItemMedia>
        <ItemContent className="min-w-0">
          <ItemTitle>{title}</ItemTitle>
          {request.message && (
            <ItemDescription>{request.message}</ItemDescription>
          )}
          {shown.length > 0 && (
            <ul className="mt-1 max-h-40 overflow-y-auto font-mono text-xs text-muted-foreground">
              {shown.slice(0, MAX_SHOWN).map((resource) => (
                <li
                  key={resource}
                  className="wrap-anywhere whitespace-pre-wrap"
                >
                  {resource}
                </li>
              ))}
              {shown.length > MAX_SHOWN && (
                <li>+{shown.length - MAX_SHOWN} more</li>
              )}
            </ul>
          )}
        </ItemContent>
        <ItemActions className="max-md:basis-full max-md:justify-end">
          <Button
            size="sm"
            variant="outline"
            disabled={isReplying}
            onClick={() => reply("reject")}
          >
            Reject{" "}
            <Kbd aria-hidden className="max-md:hidden">
              Esc
            </Kbd>
          </Button>
          <Button size="sm" disabled={isReplying} onClick={() => reply("once")}>
            Allow{" "}
            <Kbd
              aria-hidden
              className="bg-primary-foreground/20 text-inherit max-md:hidden"
            >
              ↩
            </Kbd>
          </Button>
        </ItemActions>
      </Item>
    </div>
  );
}
