import { useLingui } from "@lingui/react/macro";
import { useMutation, useQuery } from "@tanstack/react-query";
import { CornerLeftUpIcon, FolderIcon } from "lucide-react";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ErrorLine } from "@/components/ErrorLine";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandDialog,
  CommandGroup,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group";
import { Kbd } from "@/components/ui/kbd";
import { chooseFolder, readFolder } from "@/lib/folders";

/** What is typed is the answer; the list helps to type it. */
function Browser({
  start,
  onChoose,
}: {
  start: string;
  onChoose: (directory: string) => void;
}) {
  const { t } = useLingui();
  const [typed, setTyped] = useState(start);
  const [marked, setMarked] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const end = typed.lastIndexOf("/") + 1;
  const folder = typed.slice(0, end);
  const name = typed.slice(end).toLowerCase();
  const { data, error } = useQuery({
    queryKey: ["folder", folder],
    queryFn: () => readFolder(folder),
    retry: false,
    gcTime: 0,
  });
  const choose = useMutation({ mutationFn: chooseFolder, onSuccess: onChoose });

  const found = (data?.folders ?? []).filter(
    (f) =>
      f.toLowerCase().startsWith(name) &&
      (name.startsWith(".") || !f.startsWith(".")),
  );
  const same = found.find((f) => f.toLowerCase() === name);
  const isNew = error !== null || (data && name !== "" && same === undefined);
  const parent = folder.replace(/[^/]*\/$/, "");
  const problem = choose.error ?? error;

  const type = (next: string) => {
    choose.reset();
    setTyped(next);
  };
  /** Shows the end of the path, which counts, also when it is too long. */
  const go = (next: string) => {
    flushSync(() => type(next));
    input.current?.focus();
    input.current?.scrollTo({ left: input.current.scrollWidth });
  };
  const submit = () => choose.mutate(same ? folder + same : typed);

  return (
    <Command
      shouldFilter={false}
      // cmdk marks no row again after the marked one is gone.
      value={found.includes(marked) ? marked : (found[0] ?? "")}
      onValueChange={setMarked}
      onKeyDown={(e) => {
        if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey)) return;
        e.preventDefault();
        submit();
      }}
    >
      <div className="p-1 pb-0">
        <InputGroup>
          <InputGroupAddon>
            <InputGroupButton
              size="icon-xs"
              aria-label={t`Enclosing folder`}
              title={t`Enclosing folder`}
              disabled={parent === ""}
              onClick={() => go(parent)}
            >
              <CornerLeftUpIcon />
            </InputGroupButton>
          </InputGroupAddon>
          <InputGroupInput
            ref={input}
            autoFocus
            aria-label={t`Folder`}
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            value={typed}
            // A whole path pasted behind the one that is there replaces it.
            onChange={(e) =>
              type(e.target.value.replace(/^.*\/(?=\/|~\/)/, ""))
            }
          />
        </InputGroup>
      </div>
      <CommandList className="h-[min(18rem,50vh)]">
        <CommandGroup>
          {found.map((f) => (
            <CommandItem
              key={f}
              value={f}
              onSelect={() => go(`${folder}${f}/`)}
            >
              <FolderIcon className="text-muted-foreground" />
              <span className="truncate">{f}</span>
            </CommandItem>
          ))}
        </CommandGroup>
        {problem && (
          <div className="px-3">
            <ErrorLine message={problem.message} />
          </div>
        )}
      </CommandList>
      <div className="flex justify-end border-t p-2">
        <Button size="sm" disabled={choose.isPending} onClick={submit}>
          {isNew ? t`Create and use` : t`Use this folder`}{" "}
          <Kbd aria-hidden className="bg-primary-foreground/20 text-inherit">
            ⌘↩
          </Kbd>
        </Button>
      </div>
    </Command>
  );
}

/** Finds a folder on the computer that the server runs on, by typing its
 *  path or walking there. */
export function FolderDialog({
  open,
  onOpenChange,
  start,
  onChoose,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The folder it opens with, with a slash at the end. */
  start: string;
  onChoose: (directory: string) => void;
}) {
  const { t } = useLingui();
  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t`Choose folder`}
      description={t`Type a path, or walk through the folders`}
      className="top-1/2 -translate-y-1/2"
    >
      <Browser
        start={start}
        onChoose={(directory) => {
          onOpenChange(false);
          onChoose(directory);
        }}
      />
    </CommandDialog>
  );
}
