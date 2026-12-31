import { Trans } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { Kbd } from "@/components/ui/kbd";
import { SidebarTrigger, useSidebar } from "@/components/ui/sidebar";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { isDesktopShell } from "@/lib/desktop-shell";
import { cn } from "@/lib/utils";

/** The page's top row, one of the window's drag regions. Without the chat
 *  list beside it, it starts after the traffic lights. */
export function TopBar({
  className,
  children,
}: {
  className?: string;
  children?: ReactNode;
}) {
  const { open, isMobile } = useSidebar();
  return (
    <header
      data-window-drag
      className={cn(
        "flex h-12 shrink-0 items-center gap-2 px-3",
        isDesktopShell && (!open || isMobile) && "pl-21",
        className,
      )}
    >
      <Tooltip>
        <TooltipTrigger render={<SidebarTrigger />} />
        <TooltipContent side="bottom">
          <Trans>Toggle chat list</Trans> <Kbd>⌘B</Kbd>
        </TooltipContent>
      </Tooltip>
      {children}
    </header>
  );
}
