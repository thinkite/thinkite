import { useNavigate } from "@tanstack/react-router";
import { useSelector } from "@tanstack/react-store";
import { useSessions } from "@thinkite/oc-client/react";
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { ocStore } from "@/lib/oc";
import { searchOpen } from "@/lib/prefs";
import { UNTITLED } from "./use-chat-menu";

/** Finds a chat by its title (⌘K); all of them, latest first, until then. */
export function SearchDialog() {
  const open = useSelector(searchOpen);
  const sessions = useSessions(ocStore);
  const navigate = useNavigate();
  const onOpenChange = (next: boolean) => searchOpen.set(next);
  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Search"
      description="Search chats by title"
    >
      <Command
        // cmdk's own filter also finds letters with others in between.
        filter={(_, query, title) =>
          title?.[0]?.toLowerCase().includes(query.trim().toLowerCase()) ? 1 : 0
        }
      >
        <CommandInput placeholder="Search chats" />
        <CommandList>
          <CommandEmpty>No chats found</CommandEmpty>
          <CommandGroup heading="Chats">
            {sessions.map(({ id, title }) => (
              <CommandItem
                key={id}
                value={id}
                keywords={[title || UNTITLED]}
                onSelect={() => {
                  onOpenChange(false);
                  void navigate({
                    to: "/session/$sessionId",
                    params: { sessionId: id },
                  });
                }}
              >
                <span className="truncate">{title || UNTITLED}</span>
              </CommandItem>
            ))}
          </CommandGroup>
        </CommandList>
      </Command>
    </CommandDialog>
  );
}
