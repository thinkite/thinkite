import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import type { SessionInfo } from "@thinkite/client";
import { ArchiveIcon, PencilIcon, Trash2Icon } from "lucide-react";
import { type ComponentProps, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import type {
  ContextMenuItem,
  ContextMenuSeparator,
} from "@/components/ui/context-menu";
import type {
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { client } from "@/lib/client";

/** What a chat without a title is called: one whose first reply runs. */
export const UNTITLED = msg`New chat`;

const warn = (what: string) => (err: unknown) =>
  console.warn(`[session] ${what} failed:`, err);

/** What can be done to a chat, in the list and in the title bar. */
export function useChatMenu(session: SessionInfo) {
  const { t } = useLingui();
  const title = session.title || t(UNTITLED);
  const navigate = useNavigate();
  const isOpen = useRouterState({
    select: (s) => s.location.pathname === `/session/${session.id}`,
  });
  const [renaming, setRenaming] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  // Enter, Escape and the blur that follows each must end it once.
  const editing = useRef(false);

  function startRename() {
    editing.current = true;
    setRenaming(true);
  }

  /** From outside the menu, which else gives the field the focus. */
  function rename() {
    flushSync(startRename);
    input.current?.focus();
  }

  function endRename(next?: string) {
    if (!editing.current) return;
    editing.current = false;
    setRenaming(false);
    const value = next?.trim();
    // The bus brings the new title.
    if (value && value !== session.title)
      client.renameSession(session.id, value).catch(warn("rename"));
  }

  // The bus takes the row out of the list.
  const leave = (what: string, action: () => Promise<void>) =>
    action()
      .then(() => (isOpen ? navigate({ to: "/" }) : undefined))
      .catch(warn(what));

  const inputProps: ComponentProps<"input"> = {
    ref: input,
    "aria-label": t`Chat title`,
    defaultValue: title,
    onFocus: (e) => e.target.select(),
    onBlur: (e) => endRename(e.target.value),
    onKeyDown: (e) => {
      if (e.nativeEvent.isComposing) return;
      if (e.key === "Enter") endRename(e.currentTarget.value);
      if (e.key === "Escape") endRename();
    },
  };

  const items = (
    Item: typeof DropdownMenuItem | typeof ContextMenuItem,
    Separator: typeof DropdownMenuSeparator | typeof ContextMenuSeparator,
  ) => (
    <>
      <Item onClick={startRename}>
        <PencilIcon /> <Trans>Rename</Trans>
      </Item>
      <Item
        onClick={() =>
          void leave("archive", () => client.archiveSession(session.id))
        }
      >
        <ArchiveIcon /> <Trans>Archive</Trans>
      </Item>
      <Separator />
      <Item variant="destructive" onClick={() => setConfirming(true)}>
        <Trash2Icon /> <Trans>Delete…</Trans>
      </Item>
    </>
  );

  // Renaming takes the focus to the field; a menu closed by keyboard gives
  // it back to its button, one closed by mouse does not.
  const finalFocus = (closeType: string) =>
    editing.current ? input.current : closeType === "keyboard";

  const dialog = (
    <ConfirmDialog
      open={confirming}
      onOpenChange={setConfirming}
      title={t`Delete this chat?`}
      description={t`“${title}” and all of its history will be deleted. This can't be undone.`}
      action={t`Delete`}
      onConfirm={() =>
        void leave("delete", () => client.deleteSession(session.id))
      }
    />
  );

  return { title, renaming, rename, inputProps, items, finalFocus, dialog };
}
