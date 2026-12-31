import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { SessionInfo } from "@thinkite/client";
import { EllipsisIcon } from "lucide-react";
import { useState } from "react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  SidebarInput,
  SidebarMenuAction,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { useChatMenu } from "./use-chat-menu";

export type ChatStatus = "waiting" | "running" | "failed" | "unread";

const DOTS = {
  waiting: [msg`Waiting for you`, "bg-amber-500"],
  failed: [msg`Failed`, "bg-destructive"],
  unread: [msg`New reply`, "bg-blue-500"],
} as const;

/** Where the "more" button shows on hover, so it gives way to that. In a
 *  narrow window, where the button always shows, it sits beside it. */
function Status({ status }: { status: ChatStatus }) {
  const { t } = useLingui();
  return (
    <SidebarMenuBadge className="max-md:right-8 md:group-hover/menu-item:opacity-0 md:group-has-focus-visible/menu-item:opacity-0 md:group-has-aria-expanded/menu-item:opacity-0">
      {status === "running" ? (
        <Spinner aria-label={t`Working`} className="size-3.5 opacity-60" />
      ) : (
        <span
          role="img"
          aria-label={t(DOTS[status][0])}
          className={cn("size-2 rounded-full", DOTS[status][1])}
        />
      )}
    </SidebarMenuBadge>
  );
}

/** A chat in the list. Its "more" button and a right click open the same
 *  menu. */
export function ChatRow({
  session,
  active,
  status,
  onSelect,
}: {
  session: SessionInfo;
  active: boolean;
  status: ChatStatus | null;
  onSelect: () => void;
}) {
  const { t } = useLingui();
  const [moreOpen, setMoreOpen] = useState(false);
  const { title, renaming, inputProps, items, finalFocus, dialog } =
    useChatMenu(session);

  return (
    <SidebarMenuItem>
      <ContextMenu>
        {renaming ? (
          <SidebarInput {...inputProps} />
        ) : (
          <ContextMenuTrigger
            render={
              <SidebarMenuButton
                isActive={active}
                className={cn(
                  "data-popup-open:bg-sidebar-accent",
                  status && "max-md:pr-14!",
                )}
                onClick={onSelect}
              />
            }
          >
            <span>{title}</span>
          </ContextMenuTrigger>
        )}
        <ContextMenuContent finalFocus={finalFocus}>
          {items(ContextMenuItem, ContextMenuSeparator)}
        </ContextMenuContent>
      </ContextMenu>
      {status !== null && !renaming && <Status status={status} />}

      <DropdownMenu open={moreOpen} onOpenChange={setMoreOpen}>
        <DropdownMenuTrigger
          render={
            <SidebarMenuAction
              hidden={renaming}
              // Not `showOnHover`: that also shows it while anything in the
              // row has the focus, so it stayed after a click.
              className="top-1! right-1 w-6 rounded-lg text-muted-foreground group-hover/menu-item:opacity-100 group-has-focus-visible/menu-item:opacity-100 hover:bg-sidebar-border aria-expanded:bg-sidebar-border aria-expanded:opacity-100 md:opacity-0 [&>svg]:size-3.5"
              aria-label={t`More actions for ${title}`}
              onContextMenu={(e) => {
                e.preventDefault();
                setMoreOpen(true);
              }}
            />
          }
        >
          <EllipsisIcon />
        </DropdownMenuTrigger>
        <DropdownMenuContent className="w-36" finalFocus={finalFocus}>
          {items(DropdownMenuItem, DropdownMenuSeparator)}
        </DropdownMenuContent>
      </DropdownMenu>

      {dialog}
    </SidebarMenuItem>
  );
}
