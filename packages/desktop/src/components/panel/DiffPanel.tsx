import { Trans, useLingui } from "@lingui/react/macro";
import { type FileDiffMetadata, parsePatchFiles } from "@pierre/diffs";
import { CodeView } from "@pierre/diffs/react";
import { useQuery } from "@tanstack/react-query";
import { ChevronRightIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { ErrorLine } from "@/components/ErrorLine";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { Spinner } from "@/components/ui/spinner";
import { useDark } from "@/hooks/use-dark";
import { client } from "@/lib/client";
import { vcsKeys } from "@/lib/query";
import "./diff-panel.css";

// The changes of the chat's folder: everything the branch changed since it
// left the default branch, uncommitted and untracked files included, one
// patch per file, in Pierre's CodeView, which draws the lines on screen
// only. Highlighting runs on the worker pool of <PierrePool>.

const HEADER_HEIGHT = 40;

function FileHeader({
  file,
  isOpen,
  onToggle,
}: {
  file: FileDiffMetadata;
  isOpen: boolean;
  onToggle: () => void;
}) {
  const total = (key: "additionLines" | "deletionLines") =>
    file.hunks.reduce((sum, hunk) => sum + hunk[key], 0);
  return (
    <button
      type="button"
      aria-expanded={isOpen}
      title={file.name}
      style={{ height: HEADER_HEIGHT }}
      className="group/file flex w-full items-center gap-2 border-b bg-background px-3 text-left text-sm shadow-[0_-1px] shadow-border outline-none focus-visible:ring-3 focus-visible:ring-ring/30 focus-visible:ring-inset"
      onClick={onToggle}
    >
      <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground group-aria-expanded/file:rotate-90" />
      <span className="min-w-0 flex-1 truncate">{file.name}</span>
      <span className="flex gap-1.5 text-xs tabular-nums">
        <span className="text-emerald-600 dark:text-emerald-400">
          +{total("additionLines")}
        </span>
        <span className="text-destructive">−{total("deletionLines")}</span>
      </span>
    </button>
  );
}

export function DiffPanel({ directory }: { directory: string }) {
  const { t } = useLingui();
  const isDark = useDark();
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  // Cached per folder (lib/query), read again when the panel shows, the
  // window gets the focus or git changes; the old one stays until then.
  const { data, error } = useQuery({
    queryKey: vcsKeys.diff(directory),
    queryFn: () => client.vcsDiff(directory, "branch"),
  });
  const files = useMemo(
    () =>
      parsePatchFiles(data?.map((f) => f.patch).join("\n") ?? "").flatMap(
        (patch) => patch.files,
      ),
    [data],
  );
  // The view draws a file again only for a new `version`.
  const [versions] = useState(() => new Map<string, FileDiffMetadata[]>());
  const versionOf = (file: FileDiffMetadata) => {
    const known = versions.get(file.name) ?? [];
    if (!known.includes(file)) {
      known.push(file);
      versions.set(file.name, known);
    }
    return known.indexOf(file) * 2;
  };

  const toggle = (name: string) => {
    const next = new Set(closed);
    if (!next.delete(name)) next.add(name);
    setClosed(next);
  };

  if (files.length === 0)
    return error ? (
      <div className="p-3">
        <ErrorLine message={t`Couldn't read the changes: ${error.message}`} />
      </div>
    ) : data === undefined ? (
      <Empty>
        <Spinner />
      </Empty>
    ) : (
      <Empty>
        <EmptyHeader>
          <EmptyTitle>
            <Trans>No changes</Trans>
          </EmptyTitle>
          <EmptyDescription>
            <Trans>What this branch changes shows up here</Trans>
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  return (
    <CodeView
      items={files.map((fileDiff) => {
        const collapsed = closed.has(fileDiff.name);
        return {
          id: fileDiff.name,
          type: "diff",
          fileDiff,
          collapsed,
          version: versionOf(fileDiff) + Number(collapsed),
        };
      })}
      // It draws what fits its own height, which so must be a fixed one.
      className="diff-panel h-full overflow-auto"
      renderCustomHeader={(item) =>
        item.type === "diff" && (
          <FileHeader
            file={item.fileDiff}
            isOpen={!item.collapsed}
            onToggle={() => toggle(item.id)}
          />
        )
      }
      options={{
        // The colors of the code in a reply.
        theme: { light: "github-light", dark: "github-dark" },
        themeType: isDark ? "dark" : "light",
        diffStyle: "unified",
        overflow: "wrap",
        lineDiffType: "word",
        hunkSeparators: "line-info-basic",
        stickyHeaders: true,
        // As PierrePool's: this one is for what the main thread highlights.
        preferredHighlighter: "highlights",
        layout: { paddingTop: 0, paddingBottom: 12, gap: 0 },
        itemMetrics: { diffHeaderHeight: HEADER_HEIGHT },
      }}
    />
  );
}
