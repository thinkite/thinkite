import { Trans, useLingui } from "@lingui/react/macro";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { useSelector } from "@tanstack/react-store";
import { isUnread, rootOf, type SessionInfo } from "@thinkite/client";
import {
  useFailed,
  useRunning,
  useSessions,
  useWaiting,
} from "@thinkite/client/react";
import {
  DownloadIcon,
  SearchIcon,
  SettingsIcon,
  SquarePenIcon,
} from "lucide-react";
import type { ReactElement } from "react";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@/components/ui/sidebar";
import { Spinner } from "@/components/ui/spinner";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { chatStore } from "@/lib/client";
import { isDesktopShell } from "@/lib/desktop-shell";
import { openSettings, searchOpen } from "@/lib/prefs";
import { UNREAD_SINCE } from "@/lib/unread";
import { installUpdate, readyVersion, useUpdate } from "@/lib/update";
import { ChatRow, type ChatStatus } from "./ChatRow";
import { ComputerSwitch } from "./ComputerSwitch";
import { ServerStatus } from "./ServerStatus";

/** Shows its shortcut on hover only: the focus also comes
 *  back to the row by itself, when a dialog closes. */
function KeyHint({
  label,
  keys,
  side = "right",
  children,
}: {
  label: string;
  keys: string;
  side?: "right" | "top";
  children: ReactElement;
}) {
  return (
    <Tooltip
      onOpenChange={(_, details) => {
        if (details.reason === "trigger-focus") details.cancel();
      }}
    >
      <TooltipTrigger render={children} />
      <TooltipContent side={side}>
        {label} <Kbd>{keys}</Kbd>
      </TooltipContent>
    </Tooltip>
  );
}

/** What a chat's row says, most urgent first: a permission request or
 *  question waiting (in it or a subagent of it), a turn in flight, then a
 *  finished turn not looked at yet, failed or not. */
function statusOf(
  s: SessionInfo,
  waiting: ReadonlySet<string>,
  running: ReadonlySet<string>,
  failed: Readonly<Record<string, true>>,
): ChatStatus | null {
  if (waiting.has(s.id)) return "waiting";
  if (running.has(s.id)) return "running";
  if (!isUnread(s, UNREAD_SINCE)) return null;
  return failed[s.id] ? "failed" : "unread";
}

/** The app's update, only once it waits for the restart; Settings → About
 *  says the rest. */
function UpdateButton() {
  const { t } = useLingui();
  const update = useUpdate();
  if (update === null) return null;
  const { state } = update;
  const installing = state.status === "installing";
  const ready = readyVersion(state);
  if (!installing && ready === undefined) return null;
  const label = installing
    ? t`Restarting to update`
    : update.notApplied === ready
      ? t`Thinkite ${ready} didn't install last time. Restart to try again`
      : t`Restart to update to Thinkite ${ready}`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="icon-sm"
            aria-label={label}
            disabled={installing}
            onClick={() => void installUpdate()}
          />
        }
      >
        {installing ? <Spinner /> : <DownloadIcon />}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

export function AppSidebar() {
  const { t } = useLingui();
  const navigate = useNavigate();
  const sessions = useSessions(chatStore);
  const running = useRunning(chatStore);
  const waiting = useWaiting(chatStore);
  const failed = useFailed(chatStore);
  const { isMobile, setOpenMobile } = useSidebar();
  // The sidebar sits outside the route tree, so the open session comes off
  // the location rather than route params.
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const openId = pathname.match(/^\/session\/([^/]+)$/)?.[1];
  // A subagent's session isn't listed: its root's row stays selected.
  const selectedId = useSelector(chatStore.session.info, (all) =>
    openId === undefined ? undefined : rootOf(openId, all),
  );

  /** In a narrow window the list lies over the chat: it goes first. */
  const leaving = (action: () => void) => () => {
    setOpenMobile(false);
    action();
  };

  return (
    // The panel around it holds its width (__root); in a narrow window it is
    // a drawer. As high as the window, so that only the list scrolls and
    // Settings stays at the bottom.
    <Sidebar
      collapsible={isMobile ? "offcanvas" : "none"}
      data-window-glass={isMobile ? undefined : ""}
      className="h-svh w-full"
    >
      {/* The window's top row, where the traffic lights are. */}
      {isDesktopShell && <div className="h-12 shrink-0" data-window-drag />}
      <SidebarHeader className={isDesktopShell ? "pt-0" : undefined}>
        <SidebarMenu>
          <SidebarMenuItem>
            <KeyHint label={t`New chat`} keys="⌘N">
              <SidebarMenuButton
                isActive={pathname === "/"}
                onClick={leaving(() => void navigate({ to: "/" }))}
              >
                <SquarePenIcon />
                <span>
                  <Trans>New chat</Trans>
                </span>
              </SidebarMenuButton>
            </KeyHint>
          </SidebarMenuItem>
          <SidebarMenuItem>
            <KeyHint label={t`Search`} keys="⌘K">
              <SidebarMenuButton onClick={leaving(() => searchOpen.set(true))}>
                <SearchIcon />
                <span>
                  <Trans>Search</Trans>
                </span>
              </SidebarMenuButton>
            </KeyHint>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>

      <SidebarContent>
        {sessions.length > 0 && (
          <SidebarGroup>
            <SidebarGroupLabel>
              <Trans>Recent</Trans>
            </SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                {sessions.map((s) => (
                  <ChatRow
                    key={s.id}
                    session={s}
                    active={s.id === selectedId}
                    status={statusOf(s, waiting, running, failed)}
                    onSelect={leaving(
                      () =>
                        void navigate({
                          to: "/session/$sessionId",
                          params: { sessionId: s.id },
                        }),
                    )}
                  />
                ))}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        )}
      </SidebarContent>

      <SidebarFooter>
        <SidebarMenu>
          <ServerStatus />
          <SidebarMenuItem className="flex items-center justify-end gap-1">
            <ComputerSwitch />
            <KeyHint label={t`Settings`} keys="⌘," side="top">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={t`Settings`}
                // As the rows: the usual gray is white on the window's glass.
                className="hover:bg-sidebar-accent dark:hover:bg-sidebar-accent"
                onClick={leaving(() => openSettings())}
              >
                <SettingsIcon />
              </Button>
            </KeyHint>
            <UpdateButton />
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
}
