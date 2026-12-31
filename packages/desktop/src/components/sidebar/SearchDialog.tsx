import { Trans, useLingui } from "@lingui/react/macro";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useSelector } from "@tanstack/react-store";
import { useSessions } from "@thinkite/client/react";
import { useState } from "react";
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { client, chatStore } from "@/lib/client";
import { searchOpen } from "@/lib/prefs";
import { UNTITLED } from "./use-chat-menu";

/** The chats of the list, which match at once, and the older ones the
 *  service finds. */
function useChats(query: string) {
  const listed = useSessions(chatStore);
  const { data, isFetching } = useQuery({
    queryKey: ["find-chats", query],
    queryFn: () => client.listSessions({ search: query }),
    enabled: query !== "",
    // The last matches stay until the next ones are in.
    placeholderData: keepPreviousData,
    gcTime: 0,
  });
  const known = new Set(listed.map((s) => s.id));
  const older =
    query === "" ? [] : (data?.sessions ?? []).filter((s) => !known.has(s.id));
  return { chats: [...listed, ...older], isFetching };
}

function Search() {
  const { t } = useLingui();
  const navigate = useNavigate();
  const [text, setText] = useState("");
  const { chats, isFetching } = useChats(text.trim());
  return (
    <Command
      // cmdk's own filter also finds letters with others in between.
      filter={(_, query, title) =>
        title?.[0]?.toLowerCase().includes(query.trim().toLowerCase()) ? 1 : 0
      }
    >
      <CommandInput
        placeholder={t`Search chats`}
        value={text}
        onValueChange={setText}
      />
      <CommandList>
        {!isFetching && (
          <CommandEmpty>
            <Trans>No chats found</Trans>
          </CommandEmpty>
        )}
        <CommandGroup heading={t`Chats`}>
          {chats.map(({ id, title }) => (
            <CommandItem
              key={id}
              value={id}
              keywords={[title || t(UNTITLED)]}
              onSelect={() => {
                searchOpen.set(false);
                void navigate({
                  to: "/session/$sessionId",
                  params: { sessionId: id },
                });
              }}
            >
              <span className="truncate">{title || t(UNTITLED)}</span>
            </CommandItem>
          ))}
        </CommandGroup>
      </CommandList>
    </Command>
  );
}

/** Finds a chat by its title (⌘K), among all of them; the latest ones are
 *  there before anything is typed. */
export function SearchDialog() {
  const { t } = useLingui();
  const open = useSelector(searchOpen);
  return (
    <CommandDialog
      open={open}
      onOpenChange={(next) => searchOpen.set(next)}
      title={t`Search`}
      description={t`Search chats by title`}
    >
      <Search />
    </CommandDialog>
  );
}
