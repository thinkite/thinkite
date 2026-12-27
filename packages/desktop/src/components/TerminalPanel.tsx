import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { useSelector } from "@tanstack/react-store";
import { TerminalIcon } from "lucide-react";
import { useEffect, useState } from "react";
import {
  closeTerminal,
  dropTerminal,
  loadTerminals,
  MAX_TERMINALS,
  openTerminal,
  selectTerminal,
  type Terminals,
  terminalAddress,
  terminalOf,
  terminals,
} from "../lib/terminals";
import { PanelTabs } from "./PanelTabs";
import { TerminalPane } from "./TerminalPane";

// The terminal surface: a session's shells as tabs, after DeepSeek
// Harness's terminal dock. A tab's pane mounts the first time it is
// selected — TerminalPane measures its cell grid on mount and must be laid
// out then (the route's lazy attach, one level down) — and then stays
// mounted, hidden when not selected, so it keeps its buffer. Closing a tab
// ends its shell, and a shell that exits closes its tab.

export function TerminalPanel({ sessionId }: { sessionId: string }) {
  const known = useSelector(terminals, (all) => all[sessionId]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    loadTerminals(sessionId).catch((e: unknown) =>
      setError(e instanceof Error ? e.message : String(e)),
    );
  }, [sessionId]);
  if (known === undefined)
    return error === null ? null : (
      <div className="p-3">
        <Banner
          status="error"
          title="Couldn't read the terminals"
          description={error}
        />
      </div>
    );
  return <Tabs sessionId={sessionId} known={known} />;
}

function Tabs({ sessionId, known }: { sessionId: string; known: Terminals }) {
  const { open, active } = known;
  const add = () => openTerminal(sessionId);
  const [seen, setSeen] = useState(() => new Set([active]));
  if (!seen.has(active)) setSeen(new Set(seen).add(active));

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="h-10 shrink-0 border-b border-[var(--color-border)] px-2">
        <PanelTabs
          label="Terminals"
          tabs={open.map(({ n }) => ({
            id: String(n),
            label: `Terminal ${n}`,
            icon: <TerminalIcon />,
            closeLabel: "Close terminal",
            panelId: `terminal-${sessionId}-${n}`,
          }))}
          activeId={open.length > 0 ? String(active) : undefined}
          onSelect={(id) => selectTerminal(sessionId, Number(id))}
          onClose={(id) => {
            const tab = open.find(({ n }) => n === Number(id));
            if (tab !== undefined) closeTerminal(sessionId, tab);
          }}
          onAdd={add}
          addLabel="New terminal"
          isAddDisabled={open.length >= MAX_TERMINALS}
        />
      </div>
      {open.length === 0 ? (
        <div className="flex flex-1 items-center justify-center">
          <EmptyState
            title="No terminals"
            description="Open a shell in this session's folder."
            icon={<Icon icon={TerminalIcon} size="lg" color="secondary" />}
            actions={<Button label="New terminal" size="sm" onClick={add} />}
            isCompact
          />
        </div>
      ) : (
        <div className="min-h-0 flex-1 p-2">
          {open
            .filter((tab) => seen.has(tab.n))
            .map((tab) => (
              <div
                key={tab.n}
                id={`terminal-${sessionId}-${tab.n}`}
                role="tabpanel"
                className={tab.n === active ? "h-full" : "hidden"}
              >
                <TerminalPane
                  start={(size) => terminalOf(sessionId, tab, size)}
                  address={terminalAddress}
                  onExit={() => dropTerminal(sessionId, tab.n)}
                />
              </div>
            ))}
        </div>
      )}
    </div>
  );
}
