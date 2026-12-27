import type { SessionInfo } from "@thinkite/oc-client";
import { EllipsisIcon } from "lucide-react";
import { useChatMenu } from "@/components/sidebar/use-chat-menu";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";

/** The chat's title in the top row, with the menu its row in the list has. */
export function ChatTitle({ session }: { session: SessionInfo }) {
  const { title, renaming, inputProps, items, finalFocus, dialog } =
    useChatMenu(session);
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1">
      {renaming ? (
        <Input {...inputProps} className="h-7 max-w-72" />
      ) : (
        <h1 className="truncate text-sm">{title}</h1>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              hidden={renaming}
              className="text-muted-foreground"
              aria-label="More actions"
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
    </div>
  );
}
