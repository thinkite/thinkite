import { useLingui } from "@lingui/react/macro";
import {
  CircleUserIcon,
  FileIcon,
  FolderIcon,
  SparklesIcon,
} from "lucide-react";
import { useEffect, useRef } from "react";
import { cn } from "@/lib/utils";
import type { Suggestion } from "./use-suggestions";

const ICONS = {
  skill: SparklesIcon,
  agent: CircleUserIcon,
  file: FileIcon,
  folder: FolderIcon,
};

export const optionId = (list: string, index: number) => `${list}-${index}`;

/** The composer's suggestions, above it. The message field keeps the focus
 *  and says by `aria-activedescendant` which one is at hand. */
export function SuggestionList({
  id,
  suggestions,
  active,
  onActive,
  onPick,
}: {
  id: string;
  suggestions: readonly Suggestion[];
  active: number;
  onActive: (index: number) => void;
  onPick: (suggestion: Suggestion) => void;
}) {
  const { t } = useLingui();
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [active]);
  return (
    <div
      ref={list}
      id={id}
      role="listbox"
      aria-label={t`Suggestions`}
      className="absolute inset-x-0 bottom-full z-20 mb-2 max-h-72 scroll-py-1 overflow-y-auto overscroll-contain rounded-2xl bg-popover p-1 text-sm text-popover-foreground shadow-lg ring-1 ring-foreground/5 dark:ring-foreground/10"
    >
      {suggestions.map((suggestion, i) => {
        const { kind, label, detail } = suggestion;
        const Icon = kind === "command" ? undefined : ICONS[kind];
        const isPath = kind === "file" || kind === "folder";
        return (
          <div
            key={`${kind}:${label}`}
            id={optionId(id, i)}
            role="option"
            tabIndex={-1}
            aria-selected={i === active}
            className={cn(
              "flex cursor-default items-center gap-2 rounded-xl px-2 py-1.5",
              i === active && "bg-accent text-accent-foreground",
            )}
            onMouseMove={() => onActive(i)}
            // Before the field loses the focus.
            onMouseDown={(e) => {
              e.preventDefault();
              onPick(suggestion);
            }}
          >
            {Icon && <Icon className="size-4 shrink-0 text-muted-foreground" />}
            <span className={isPath ? "truncate" : "shrink-0"}>
              {isPath ? label.slice(1) : label}
            </span>
            {detail && (
              <span className="truncate text-muted-foreground">{detail}</span>
            )}
          </div>
        );
      })}
    </div>
  );
}
