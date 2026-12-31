import { useLingui } from "@lingui/react/macro";
import { createRootRoute, Outlet, useNavigate } from "@tanstack/react-router";
import { useSelector } from "@tanstack/react-store";
import { useConnectionStatus, useWaiting } from "@thinkite/client/react";
import { useEffect, useState } from "react";
import { usePanelRef } from "react-resizable-panels";
import { AppSidebar } from "@/components/sidebar/AppSidebar";
import { SearchDialog } from "@/components/sidebar/SearchDialog";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar";
import { Spinner } from "@/components/ui/spinner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { isMobileNow, useIsMobile } from "@/hooks/use-mobile";
import { ModelPage, SignInPage } from "../components/Onboarding";
import { PierrePool } from "../components/PierrePool";
import { ProviderDialog } from "../components/settings/ProviderDialog";
import { SettingsDialog } from "../components/settings/SettingsDialog";
import { SignInDialog } from "../components/settings/SignInDialog";
import { useIsSignedIn } from "../lib/account";
import { chatStore } from "../lib/client";
import { isHere } from "../lib/computers";
import { isDesktopShell } from "../lib/desktop-shell";
import { useNeedsKey } from "../lib/models";
import {
  addKeyOpen,
  prefs,
  searchOpen,
  openSettings,
  updatePrefs,
} from "../lib/prefs";

export const Route = createRootRoute({
  // PierrePool at the root: the pool is a refcounted module singleton — were
  // it mounted per-route, leaving the route would terminate the workers and
  // the next visit would cold-boot them again. Root placement initializes
  // once at app launch and every diff surface (session Diff tab, P2
  // transcript tool-call diffs) shares the warm pool.
  //
  // The sidebar lives here too: it is global chrome
  // (t3code-style), not route content — it survives navigation, so xterm-less
  // routes and session routes share one list and one resize state.
  component: RootLayout,
});

// Electron hiddenInset: the window has a transparent titlebar. Nothing is
// pushed down for it: the traffic lights sit in the sidebar's top row, and
// that row, the session title bar and the landing page's top row are the
// window's drag regions (lib/desktop-shell).

function RootLayout() {
  const connecting = useFirstConnect();
  if (connecting) return <LoadingScreen />;
  return <Connected />;
}

/** The app; the first time a page that asks for a key, and one that asks to
 *  sign in, each only if there is none. */
function Connected() {
  const page = useFirstPage();
  return (
    <>
      {page ?? (
        <PierrePool>
          <RootChrome />
        </PierrePool>
      )}
      {/* After Settings, which opens it: the later dialog is on top. */}
      <SignInDialog />
    </>
  );
}

/** What stands in place of the app, if anything. */
function useFirstPage() {
  const { welcomed, offeredSignIn } = useSelector(prefs);
  const needsKey = useNeedsKey();
  const isSignedIn = useIsSignedIn();
  // Whoever has a key once is not greeted again after deleting it.
  useEffect(() => {
    if (needsKey === false) updatePrefs((p) => ({ ...p, welcomed: true }));
  }, [needsKey]);
  // Nor is who signed out asked to sign in.
  useEffect(() => {
    if (isSignedIn) updatePrefs((p) => ({ ...p, offeredSignIn: true }));
  }, [isSignedIn]);
  if (!welcomed && needsKey === undefined) return <LoadingScreen />;
  if (!welcomed && needsKey === true) return <ModelPage />;
  if (!offeredSignIn && isSignedIn === undefined) return <LoadingScreen />;
  if (!offeredSignIn && isSignedIn === false) return <SignInPage />;
  return null;
}

/** Longest the window waits on the first connection before it shows the
 *  app anyway (with the service notice). Another computer may be off, and
 *  the way back to this Mac is in the app. */
const FIRST_CONNECT_MAX_MS = isHere ? 15_000 : 3_000;
/** A spinner only if the wait is noticeable. */
const SPINNER_DELAY_MS = 600;

/** True until the store's first connection settles — ready, or failed
 *  after the main process tried to start the server — so the window opens on
 *  a blank page rather than flashing an empty list, as OpenCode desktop
 *  holds its splash. Never true again after that. */
function useFirstConnect(): boolean {
  const status = useConnectionStatus(chatStore);
  const [settled, setSettled] = useState(false);
  // Latched during render (React's "adjusting state" pattern), so the
  // splash drops in the same render that sees the connection settle.
  if (!settled && (status === "ready" || status === "error")) setSettled(true);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(true), FIRST_CONNECT_MAX_MS);
    return () => clearTimeout(timer);
  }, []);
  return !settled && status !== "ready" && status !== "error";
}

function LoadingScreen() {
  const [spinner, setSpinner] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSpinner(true), SPINNER_DELAY_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div
      className="flex h-screen w-screen items-center justify-center"
      data-window-drag
    >
      {spinner ? <Spinner className="text-muted-foreground" /> : null}
    </div>
  );
}

/** ⌘N opens a new chat, ⌘K finds one, ⌘, opens the settings. */
function useAppShortcuts() {
  const navigate = useNavigate();
  useEffect(() => {
    const actions: Record<string, () => void> = {
      n: () => void navigate({ to: "/" }),
      k: () => searchOpen.set(true),
      ",": () => openSettings(),
    };
    const onKey = (e: KeyboardEvent) => {
      if (!e.metaKey || e.shiftKey || e.altKey || e.ctrlKey) return;
      const action = actions[e.key];
      if (action === undefined) return;
      e.preventDefault();
      action();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navigate]);
}

/** The Dock badge counts the sessions waiting for an answer from the user
 *  (a permission request or a question, theirs or a subagent's). */
function useDockBadge() {
  const waiting = useWaiting(chatStore).size;
  useEffect(() => {
    if (!isDesktopShell) return;
    void fetch(`/api/badge?count=${waiting}`, { method: "POST" }).catch(
      () => {},
    );
  }, [waiting]);
}

/** The chat list beside the chat, there only while the window has room. */
function SidebarPanel({
  panelRef,
  open,
  onOpen,
}: {
  panelRef: ReturnType<typeof usePanelRef>;
  open: boolean;
  onOpen: (open: boolean) => void;
}) {
  const { t } = useLingui();
  // Read once: from then on the panel holds its size.
  const [{ collapsed, width }] = useState(() => prefs.get().sidebar);
  return (
    <>
      {/* Dragged to less than half its least width, it goes. */}
      <ResizablePanel
        id="sidebar"
        panelRef={panelRef}
        collapsible
        collapsedSize={0}
        minSize={200}
        maxSize={400}
        defaultSize={collapsed ? 0 : width}
        groupResizeBehavior="preserve-pixel-size"
        inert={!open}
        onResize={({ inPixels }) => {
          // A window that gets too narrow for it is not the user closing it.
          if (isMobileNow()) return;
          onOpen(inPixels > 0);
          updatePrefs((p) => ({
            ...p,
            sidebar: {
              collapsed: inPixels === 0,
              width: inPixels || p.sidebar.width,
            },
          }));
        }}
      >
        <AppSidebar />
      </ResizablePanel>
      <ResizableHandle
        aria-label={t`Resize chat list`}
        className={open ? "bg-sidebar-border" : "bg-background"}
      />
    </>
  );
}

function RootChrome() {
  useAppShortcuts();
  useDockBadge();
  const isMobile = useIsMobile();
  const sidebar = usePanelRef();
  const [open, setOpen] = useState(() => !prefs.get().sidebar.collapsed);
  const addingKey = useSelector(addKeyOpen);
  return (
    <TooltipProvider>
      <SidebarProvider
        open={open}
        onOpenChange={(next) =>
          next
            ? sidebar.current?.resize(prefs.get().sidebar.width)
            : sidebar.current?.collapse()
        }
      >
        <ResizablePanelGroup className="h-svh">
          {isMobile ? (
            <AppSidebar />
          ) : (
            <SidebarPanel panelRef={sidebar} open={open} onOpen={setOpen} />
          )}
          <ResizablePanel id="main" minSize={360}>
            <SidebarInset className="h-svh min-w-0">
              <Outlet />
            </SidebarInset>
          </ResizablePanel>
        </ResizablePanelGroup>
        <SearchDialog />
        <SettingsDialog />
        <ProviderDialog
          start={addingKey ? "add" : null}
          onClose={() => addKeyOpen.set(false)}
        />
      </SidebarProvider>
    </TooltipProvider>
  );
}
