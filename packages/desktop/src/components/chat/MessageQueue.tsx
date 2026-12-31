import { Trans, useLingui } from "@lingui/react/macro";
import { ArrowUpIcon, ListEndIcon, PaperclipIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { QueuedMessage } from "./composer-parts";
import { ComposerTray } from "./ComposerTray";

const labelOf = ({ text, files }: QueuedMessage) =>
  text || files.map((f) => f.name).join(", ");

/** The messages sent once the turn is over, on the composer's upper edge. A
 *  click on one edits it. */
export function MessageQueue({
  queue,
  editing,
  onEdit,
  onSendNow,
  onRemove,
}: {
  queue: readonly QueuedMessage[];
  /** The one in the composer. */
  editing: string | undefined;
  onEdit: (id: string | undefined) => void;
  onSendNow: (id: string) => void;
  onRemove: (id: string) => void;
}) {
  const { t } = useLingui();
  return (
    <ComposerTray>
      <ul
        aria-label={t`Queued messages`}
        className="max-h-40 min-w-0 flex-1 overflow-y-auto"
      >
        {queue.map((message) => {
          const isActive = message.id === editing;
          const label = labelOf(message);
          return (
            <li
              key={message.id}
              className={cn(
                "group/queued flex items-center gap-1 rounded-xl pr-1 focus-within:bg-foreground/5 hover:bg-foreground/5",
                isActive && "bg-foreground/5",
              )}
            >
              <button
                type="button"
                aria-label={t`Edit: ${label}`}
                className={cn(
                  "flex h-8 min-w-0 flex-1 items-center gap-2 rounded-xl px-2 text-left text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/30 focus-visible:ring-inset",
                  isActive && "text-muted-foreground",
                )}
                onClick={() => onEdit(message.id)}
              >
                <ListEndIcon className="size-4 shrink-0 text-muted-foreground" />
                <span className="truncate">{label}</span>
                {message.text !== "" && message.files.length > 0 && (
                  <PaperclipIcon
                    aria-label={t`Has attachments`}
                    className="size-3.5 shrink-0 text-muted-foreground"
                  />
                )}
              </button>
              {isActive ? (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => onEdit(undefined)}
                >
                  <Trans>Cancel</Trans>
                </Button>
              ) : (
                <div className="flex shrink-0 items-center opacity-0 group-focus-within/queued:opacity-100 group-hover/queued:opacity-100 pointer-coarse:opacity-100">
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => onSendNow(message.id)}
                  >
                    <ArrowUpIcon /> <Trans>Send now</Trans>
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={t`Remove from queue`}
                    onClick={() => onRemove(message.id)}
                  >
                    <XIcon />
                  </Button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </ComposerTray>
  );
}
