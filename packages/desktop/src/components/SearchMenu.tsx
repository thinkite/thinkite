import { Menu } from "@base-ui/react/menu";
import { SearchIcon } from "lucide-react";
import type { ComponentProps } from "react";
import { DropdownMenuContent } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

/**
 * A menu with a search field on top, inside a `Menu.FilterProvider`. The
 * field keeps the focus while searching, so shadcn's `focus:` styles never
 * show: the highlighted row is colored by `data-highlighted` here.
 */
export function SearchMenuContent({
  label,
  className,
  children,
  ...props
}: ComponentProps<typeof DropdownMenuContent> & { label: string }) {
  return (
    <DropdownMenuContent
      side="top"
      className={cn(
        "flex flex-col overflow-hidden p-0 **:data-highlighted:bg-accent **:data-highlighted:text-accent-foreground",
        className,
      )}
      {...props}
    >
      <div className="flex shrink-0 items-center gap-2 border-b px-3">
        <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
        <Menu.Input
          aria-label={label}
          placeholder={label}
          className="h-9 min-w-0 flex-1 bg-transparent! text-sm outline-none placeholder:text-muted-foreground"
        />
      </div>
      {children}
    </DropdownMenuContent>
  );
}
