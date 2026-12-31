import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useSelector } from "@tanstack/react-store";
import {
  contextTokens,
  costWithin,
  descendantsOf,
  type FileDiffInfo,
  formatModelRef,
  lastAssistantWithUsage,
  type SessionInfo,
  type VcsInfo,
} from "@thinkite/client";
import { useMessages } from "@thinkite/client/react";
import {
  ChevronRightIcon,
  FileDiffIcon,
  FolderIcon,
  FolderXIcon,
  GitBranchIcon,
  GlobeIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Progress } from "@/components/ui/progress";
import { client, chatStore } from "@/lib/client";
import { findModel, useModels } from "@/lib/models";
import { prefs, updatePrefs } from "@/lib/prefs";
import { NO_PROJECT, projectName, useHome } from "@/lib/projects";
import { vcsKeys } from "@/lib/query";
import {
  endServer,
  type HostedServer,
  isLive,
  pageOf,
  serverState,
  useServers,
} from "@/lib/servers";

// The panel's first view, a card each for: where the chat works, how full
// its context is, what the branch changes (a click opens the changes), and
// the servers the agent started there. Which cards are open is a client
// pref.

type CardID = "environment" | "context" | "changes" | "servers";

const compact = new Intl.NumberFormat("en", {
  notation: "compact",
  maximumFractionDigits: 1,
});
const usd = new Intl.NumberFormat("en", {
  style: "currency",
  currency: "USD",
});
/** Dollars, with an amount under a cent (but not none) shown as such
 *  rather than $0.00. */
const dollars = (n: number) => (n > 0 && n < 0.01 ? "<$0.01" : usd.format(n));

/**
 * What the session cost, its subagents' sessions included, and whether it
 * has any. The server keeps each session's cost on its own row, so the rows
 * below this one are read once (lib/query); the bus adds new subagents and
 * keeps every row's cost current from then on.
 */
function useCost(sessionID: string) {
  useQuery({
    queryKey: ["session", sessionID, "descendants"],
    queryFn: () => chatStore.loadDescendants(sessionID),
    staleTime: Number.POSITIVE_INFINITY,
  });
  return useSelector(
    chatStore.session.info,
    (all) => ({
      total: costWithin(sessionID, all),
      hasSubagents: descendantsOf(sessionID, all).length > 0,
    }),
    {
      compare: (a, b) =>
        a.total === b.total && a.hasSubagents === b.hasSubagents,
    },
  );
}

function InfoCard({
  id,
  title,
  summary,
  children,
}: {
  id: CardID;
  title: string;
  /** Beside the title while the card is closed. */
  summary?: string | undefined;
  children: ReactNode;
}) {
  const isOpen = useSelector(prefs, (p) => !p.infoPanel.closed.includes(id));
  return (
    <Collapsible
      open={isOpen}
      onOpenChange={(open) =>
        updatePrefs((p) => ({
          ...p,
          infoPanel: {
            closed: [
              ...p.infoPanel.closed.filter((c) => c !== id),
              ...(open ? [] : [id]),
            ],
          },
        }))
      }
      className="rounded-2xl border px-3 py-2"
    >
      <CollapsibleTrigger className="group/card flex h-6 w-full items-center gap-1">
        {title}
        <ChevronRightIcon className="size-3.5 text-muted-foreground group-aria-expanded/card:rotate-90" />
        {!isOpen && summary !== undefined && (
          <span className="ml-auto text-muted-foreground tabular-nums">
            {summary}
          </span>
        )}
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-1.5 pt-1.5 pb-1 [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground">
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}

/** A line of a card that can be clicked: grey on hover, a bit wider than
 *  its text. */
const rowButton =
  "-mx-1.5 flex min-w-0 items-center gap-2 rounded-lg px-1.5 py-1 text-left outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/30";

/** `git rev-parse --abbrev-ref` says `heads/x` when a tag is also named x. */
const branchName = (vcs: VcsInfo | null) =>
  vcs?.branch.current?.replace(/^heads\//, "");

function Environment({
  directory,
  vcs,
}: {
  directory: string;
  vcs: VcsInfo | null;
}) {
  const { t } = useLingui();
  const branch = branchName(vcs);
  const isProject = directory !== useHome();
  return (
    <InfoCard id="environment" title={t`Environment`}>
      <p className="flex items-center gap-2" title={directory}>
        {isProject ? <FolderIcon /> : <FolderXIcon />}
        <span className="truncate">
          {isProject ? projectName(directory) : t(NO_PROJECT)}
        </span>
      </p>
      {branch !== undefined && (
        <p className="flex items-center gap-2" title={branch}>
          <GitBranchIcon />
          <span className="truncate">{branch}</span>
        </p>
      )}
    </InfoCard>
  );
}

function Context({ session }: { session: SessionInfo }) {
  const { t } = useLingui();
  const rows = useMessages(chatStore, session.id);
  const models = useModels();
  const cost = useCost(session.id);
  const last = lastAssistantWithUsage(rows, session.revert);
  if (last === undefined)
    return (
      <InfoCard id="context" title={t`Context`}>
        <p className="text-muted-foreground">
          <Trans>No replies yet</Trans>
        </p>
      </InfoCard>
    );
  const model = findModel(
    models,
    formatModelRef(last.model.providerID, last.model.id),
  );
  const used = contextTokens(last.tokens);
  const limit = model?.limit.context;
  const percent =
    limit !== undefined && limit > 0
      ? Math.min(100, Math.round((used / limit) * 100))
      : null;
  const lines: [string, string][] = [
    [t`Input`, compact.format(last.tokens.input)],
    [t`Cache read`, compact.format(last.tokens.cache.read)],
    [t`Cache write`, compact.format(last.tokens.cache.write)],
    [t`Output`, compact.format(last.tokens.output)],
    [t`Reasoning`, compact.format(last.tokens.reasoning)],
    // At $0.00 too (a free model, a subscription): a missing line reads as
    // unknown, not as nothing spent.
    [cost.hasSubagents ? t`Cost with subtasks` : t`Cost`, dollars(cost.total)],
  ];
  return (
    <InfoCard
      id="context"
      title={t`Context`}
      summary={percent !== null ? `${percent}%` : compact.format(used)}
    >
      <p className="flex justify-between">
        {percent !== null ? t`${percent}% used` : t`Used`}
        <span className="text-muted-foreground">
          {compact.format(used)}
          {limit !== undefined && ` / ${compact.format(limit)}`}
        </span>
      </p>
      {percent !== null && (
        <Progress value={percent} aria-label={t`Context usage`} />
      )}
      <dl className="flex flex-col gap-1 pt-1">
        {lines.map(([label, value]) => (
          <div key={label} className="flex justify-between">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
    </InfoCard>
  );
}

function Changes({
  vcs,
  status,
  onOpenDiff,
}: {
  vcs: VcsInfo | null;
  status: FileDiffInfo[] | null;
  onOpenDiff: () => void;
}) {
  const { t } = useLingui();
  const sum = (key: "additions" | "deletions") =>
    (status ?? []).reduce((n, f) => n + f[key], 0).toLocaleString("en");
  const files = status?.length ?? 0;
  const count = plural(files, { one: "# file", other: "# files" });
  return (
    <InfoCard
      id="changes"
      title={t`Changes`}
      summary={files > 0 ? count : undefined}
    >
      {files > 0 ? (
        <button type="button" className={rowButton} onClick={onOpenDiff}>
          <FileDiffIcon />+{sum("additions")} −{sum("deletions")}
          <span className="ml-auto text-muted-foreground">{count}</span>
        </button>
      ) : (
        <p className="text-muted-foreground">
          {vcs !== null && vcs.provider === undefined
            ? t`Not a git repository`
            : status === null
              ? t`Loading…`
              : t`No changes on this branch`}
        </p>
      )}
    </InfoCard>
  );
}

function ServerRow({
  entry,
  onOpenPage,
}: {
  entry: HostedServer;
  onOpenPage: (url: string) => void;
}) {
  const { t } = useLingui();
  const [isEnding, setEnding] = useState(false);
  const live = isLive(entry);
  // One that somebody else started, or that has ended, only leaves the list.
  const canStop = live && entry.command !== undefined;
  const action = canStop
    ? t`Stop ${entry.name}`
    : t`Remove ${entry.name} from the list`;
  return (
    <div className="flex items-center gap-1" title={entry.command}>
      <button
        type="button"
        className={`${rowButton} flex-1 disabled:pointer-events-none`}
        disabled={!live}
        onClick={() => onOpenPage(pageOf(entry))}
      >
        <GlobeIcon />
        <span className="truncate">{entry.name}</span>
        <span className="text-muted-foreground">:{entry.port}</span>
        <span className="ml-auto shrink-0 text-muted-foreground">
          {serverState(entry)}
        </span>
      </button>
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label={action}
        title={action}
        className="ml-1.5 [&_svg]:size-3!"
        disabled={isEnding}
        onClick={() => {
          setEnding(true);
          endServer(entry.id)
            .catch(() => undefined)
            .finally(() => setEnding(false));
        }}
      >
        {canStop ? <SquareIcon /> : <XIcon />}
      </Button>
    </div>
  );
}

/** Hidden while there are none. */
function Servers({
  directory,
  onOpenPage,
}: {
  directory: string;
  onOpenPage: (url: string) => void;
}) {
  const { t } = useLingui();
  const entries = useServers(directory);
  if (entries.length === 0) return null;
  const live = entries.filter(isLive).length;
  return (
    <InfoCard
      id="servers"
      title={t`Servers`}
      summary={live > 0 ? t`${live} running` : t`None running`}
    >
      {entries.map((e) => (
        <ServerRow key={e.id} entry={e} onOpenPage={onOpenPage} />
      ))}
    </InfoCard>
  );
}

/**
 * The repository state of `directory`, cached per folder (lib/query), so
 * the panel of another session in it — a subagent's, say — opens with it.
 * Read again on mount, when the window comes back to the front, when a
 * turn ends, and whenever the git watcher sees the folder change
 * (lib/git-events, wired by the session screen): the server pushes no event
 * for file changes.
 */
function useVcs(directory: string, isRunning: boolean) {
  const queryClient = useQueryClient();
  const vcs = useQuery({
    queryKey: vcsKeys.info(directory),
    queryFn: () => client.vcs(directory),
  });
  // The diff panel's view, counted: the whole branch. No context lines, as
  // only the counts are read.
  const status = useQuery({
    queryKey: vcsKeys.diff(directory, 0),
    queryFn: () => client.vcsDiff(directory, "branch", 0),
  });
  const wasRunning = useRef(isRunning);
  useEffect(() => {
    if (wasRunning.current && !isRunning)
      void queryClient.invalidateQueries({ queryKey: vcsKeys.all(directory) });
    wasRunning.current = isRunning;
  }, [queryClient, directory, isRunning]);
  return { vcs: vcs.data ?? null, status: status.data ?? null };
}

export function InfoPanel({
  session,
  isRunning,
  onOpenDiff,
  onOpenPage,
}: {
  session: SessionInfo;
  isRunning: boolean;
  onOpenDiff: () => void;
  /** Show a page in the panel's browser. */
  onOpenPage: (url: string) => void;
}) {
  const directory = session.location.directory;
  const { vcs, status } = useVcs(directory, isRunning);
  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto p-3 text-sm">
      <Environment directory={directory} vcs={vcs} />
      <Context session={session} />
      <Changes vcs={vcs} status={status} onOpenDiff={onOpenDiff} />
      <Servers directory={directory} onOpenPage={onOpenPage} />
    </div>
  );
}
