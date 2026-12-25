import { Button } from "@astryxdesign/core/Button";
import { Icon } from "@astryxdesign/core/Icon";
import { ResizeHandle, useResizable } from "@astryxdesign/core/Resizable";
import {
  SideNav,
  SideNavItem,
  SideNavSection,
} from "@astryxdesign/core/SideNav";
import { Spinner } from "@astryxdesign/core/Spinner";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { useSelector } from "@tanstack/react-store";
import { isUnread, rootOf, type SessionInfo } from "@thinkite/oc-client";
import {
  useConnectionStatus,
  useFailed,
  useRunning,
  useSessions,
  useWaiting,
} from "@thinkite/oc-client/react";
import {
  ArrowUpCircleIcon,
  DownloadIcon,
  type LucideIcon,
  PanelLeftCloseIcon,
  SettingsIcon,
  SquarePenIcon,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { ocClient, ocStore } from "../lib/oc";
import { openSettings, updatePrefs } from "../lib/prefs";
import { serviceInfoKey } from "../lib/query";
import { UNREAD_SINCE } from "../lib/unread";
import { installUpdate, readyVersion, useUpdate } from "../lib/update";
import { AccountButton } from "./AccountButton";

// Global session sidebar. Content after wisp's — a "New session" action,
// root sessions grouped by how long ago they were last active, one line
// each — laid out after DeepSeek Harness's: 280px wide (264–420), a
// full-width bordered New session button, a status slot at the start of
// every row so titles line up, and at the bottom the account and the
// settings, with what needs the user when something does: the service when
// it is down, the app's update when one is under way.
// Rows come from the store, so new sessions, titles and each row's status
// (waiting for you, working, failed, new reply) appear live.

const DAY = 24 * 60 * 60 * 1000;
const MINUTE = 60_000;

/** The current minute, refreshed every minute. A coarse clock is enough for
 *  day boundaries, and the refresh moves the groups on at midnight while the
 *  window stays open. */
function useMinute(): number {
  const [minute, setMinute] = useState(
    () => Math.floor(Date.now() / MINUTE) * MINUTE,
  );
  useEffect(() => {
    const timer = setInterval(
      () => setMinute(Math.floor(Date.now() / MINUTE) * MINUTE),
      MINUTE,
    );
    return () => clearInterval(timer);
  }, []);
  return minute;
}

/** Shown until opencode titles a session (after its first reply). */
export const UNTITLED = "New session";

function groupName(updatedAt: number, now: number): string {
  const startOfToday = new Date(now).setHours(0, 0, 0, 0);
  if (updatedAt >= startOfToday) return "Today";
  if (updatedAt >= startOfToday - DAY) return "Yesterday";
  if (updatedAt >= startOfToday - 7 * DAY) return "This week";
  return "Older";
}

/** "opencode 2.1.2" once connected; what is wrong otherwise. */
function useServiceStatus(): { ok: boolean; label: string } {
  const status = useConnectionStatus(ocStore);
  // Read on each (re)connect: a restarted service may be a newer one.
  const { data: info } = useQuery({
    queryKey: serviceInfoKey,
    queryFn: () => ocClient.info(),
    enabled: status === "ready",
  });
  const version = info?.version;
  if (status === "ready")
    return { ok: true, label: version ? `opencode ${version}` : "opencode" };
  if (status === "error") return { ok: false, label: "No opencode service" };
  return { ok: false, label: "Connecting…" };
}

/** The footer's notice while the service is down; nothing once it is up
 *  (Settings → Server shows it then). Opening the app and each prompt try
 *  to start it, so this means that failed (opencode isn't installed, say)
 *  or the service stopped. */
function ServiceNotice() {
  const service = useServiceStatus();
  if (service.ok) return null;
  return (
    <Button
      label={service.label}
      variant="ghost"
      size="sm"
      tooltip="Thinkite couldn't reach opencode. Open Settings → Server"
      icon={<StatusDot variant="warning" label={service.label} />}
      style={{ width: "100%", justifyContent: "flex-start" }}
      onClick={() => openSettings("server")}
    />
  );
}

/** The app's update beside the gear, after DeepSeek Harness's, as an icon
 *  with a tooltip: shown only while one downloads or waits for the restart
 *  (a failed install keeps waiting). The download starts on its own; the
 *  restart is the user's. A failed check (offline, say) stays out of the
 *  sidebar: the hourly check retries, and Settings → About says why. */
function UpdateButton() {
  const update = useUpdate();
  if (update === null) return null;
  const { state } = update;
  const ready = readyVersion(state);
  const button = (
    label: string,
    icon: LucideIcon,
    props: {
      variant?: "primary" | "ghost";
      isLoading?: boolean;
      onClick?: () => void;
    },
  ) => (
    <Button
      label={label}
      tooltip={label}
      variant={props.variant ?? "ghost"}
      size="sm"
      isIconOnly
      isLoading={props.isLoading}
      icon={<Icon icon={icon} size="sm" />}
      onClick={props.onClick}
    />
  );
  if (state.status === "downloading")
    return button(
      `Downloading Thinkite ${state.version}… ${state.percent}%`,
      DownloadIcon,
      { onClick: () => openSettings("about") },
    );
  if (state.status === "installing")
    return button("Restarting to update…", ArrowUpCircleIcon, {
      isLoading: true,
    });
  if (ready !== undefined)
    return button(
      update.notApplied === ready
        ? `Thinkite ${ready} didn't install last time. Restart to try again`
        : state.status === "error"
          ? `${state.message} Restart to try again`
          : `Restart to update to Thinkite ${ready}`,
      ArrowUpCircleIcon,
      { variant: "primary", onClick: () => void installUpdate() },
    );
  return null;
}

type RowState = "waiting" | "running" | "failed" | "unread";

/** What the row's status slot shows, most urgent first: a permission
 *  request or question waiting (on the session or a subagent of it), a
 *  turn in flight, then a finished turn not looked at yet — failed or not. */
function rowState(
  s: SessionInfo,
  waiting: ReadonlySet<string>,
  running: ReadonlySet<string>,
  failed: Readonly<Record<string, true>>,
): RowState | null {
  if (waiting.has(s.id)) return "waiting";
  if (running.has(s.id)) return "running";
  if (!isUnread(s, UNREAD_SINCE)) return null;
  return failed[s.id] ? "failed" : "unread";
}

/** A fixed slot at the row's start, so titles line up. */
function RowStatus({ state }: { state: RowState | null }) {
  return (
    <span className="inline-flex size-4 items-center justify-center">
      {state === "waiting" ? (
        <StatusDot variant="warning" label="Waiting for you" />
      ) : state === "running" ? (
        <span className="inline-flex" title="Working">
          <Spinner size="sm" shade="subtle" />
        </span>
      ) : state === "failed" ? (
        <StatusDot variant="error" label="Failed" />
      ) : state === "unread" ? (
        <StatusDot variant="accent" label="New reply" />
      ) : null}
    </span>
  );
}

export function SessionSidebar() {
  const navigate = useNavigate();
  const sessions = useSessions(ocStore);
  const running = useRunning(ocStore);
  const waiting = useWaiting(ocStore);
  const failed = useFailed(ocStore);
  // Sized here rather than through SideNav's `resizable`: its handle sits
  // inside the nav's right edge, on top of the list's scrollbar (and SideNav
  // clips it there). This one hangs just past that edge, over the
  // transcript side.
  const width = useResizable({
    autoSaveId: "thinkite:sidebar-width",
    defaultSize: 280,
    minSize: 264,
    maxSize: 420,
  });

  // The sidebar sits outside the route tree, so the open session comes off
  // the location rather than route params.
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const openId = pathname.match(/^\/session\/([^/]+)$/)?.[1];
  // A subagent's session isn't listed: its root's row stays selected.
  const selectedId = useSelector(ocStore.session.info, (all) =>
    openId === undefined ? undefined : rootOf(openId, all),
  );

  // Rows arrive most recently updated first, so groups come out in order.
  const now = useMinute();
  const groups = useMemo(() => {
    const out: { name: string; rows: SessionInfo[] }[] = [];
    for (const s of sessions) {
      const name = groupName(s.time.updated, now);
      const last = out.at(-1);
      if (last?.name === name) last.rows.push(s);
      else out.push({ name, rows: [s] });
    }
    return out;
  }, [sessions, now]);

  return (
    <div className="flex h-full shrink-0">
      <SideNav
        style={{ width: width.size }}
        // The window's top row: the traffic lights at its start (Electron
        // places them), the collapse button at its end, both centred on
        // y 24. The negative margins take back the nav's 8px padding so the
        // whole row drags.
        header={
          <div
            className="-mx-2 -mt-2 flex h-12 items-center justify-end px-2"
            data-window-drag
          >
            <Button
              label="Collapse sidebar"
              variant="ghost"
              size="sm"
              isIconOnly
              icon={<Icon icon={PanelLeftCloseIcon} size="sm" />}
              onClick={() =>
                updatePrefs((p) => ({ ...p, sidebar: { collapsed: true } }))
              }
            />
          </div>
        }
        topContent={
          <Button
            label="New session"
            variant="secondary"
            icon={<Icon icon={SquarePenIcon} size="sm" />}
            style={{ width: "100%", justifyContent: "flex-start" }}
            onClick={() => void navigate({ to: "/" })}
          />
        }
        footer={<ServiceNotice />}
        footerIcons={
          <div className="flex w-full min-w-0 items-center gap-2 px-1">
            <div className="flex min-w-0 flex-1">
              <AccountButton />
            </div>
            <UpdateButton />
            <Button
              label="Settings"
              variant="ghost"
              size="sm"
              isIconOnly
              icon={<Icon icon={SettingsIcon} size="sm" />}
              onClick={() => openSettings()}
            />
          </div>
        }
      >
        {groups.map((g) => (
          <SideNavSection key={g.name} title={g.name}>
            {/* Session actions live in the session's title bar, so rows
              stay one quiet line. */}
            {g.rows.map((s) => (
              <SideNavItem
                key={s.id}
                label={s.title || UNTITLED}
                isSelected={s.id === selectedId}
                onClick={() =>
                  void navigate({
                    to: "/session/$sessionId",
                    params: { sessionId: s.id },
                  })
                }
                icon={
                  <RowStatus state={rowState(s, waiting, running, failed)} />
                }
              />
            ))}
          </SideNavSection>
        ))}
      </SideNav>
      {/* A 16px strip (the handle's hit area) just past the nav's edge;
          the overlay handle fills it. Fixed, not absolute: AppShell's
          sidebar panel scrolls (overflow auto) and would clip it. It
          starts below the window's 48px top row, which drags the window. */}
      <div
        className="fixed top-12 bottom-0 z-20 w-4"
        style={{ left: width.size }}
      >
        <ResizeHandle
          direction="horizontal"
          position="overlay"
          pillPlacement="end"
          isAlwaysVisible={false}
          resizable={width.props}
          label="Resize sidebar"
        />
      </div>
    </div>
  );
}
