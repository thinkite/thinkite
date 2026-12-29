import { useSelector } from "@tanstack/react-store";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  ExternalLinkIcon,
  GlobeIcon,
  RotateCwIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useAppSetting } from "@/lib/app-setting";
import {
  addressToUrl,
  type BrowserTab,
  browserStatus,
  closeBrowserTab,
  connectBrowser,
  navigateBrowser,
  openBrowserTab,
  selectBrowserTab,
  showInBrowser,
  watchBrowser,
} from "@/lib/browser";
import { isDesktopShell } from "@/lib/desktop-shell";
import { stoppedServerAt, useServers } from "@/lib/servers";
import { StreamStage } from "./browser/stage";
import { PanelTabs } from "./PanelTabs";

// The browser surface: tabs of the user's own browser, signed in as they
// are there. The Thinkite extension in that browser holds the tabs and
// streams the one on screen; the picture and the input going back are
// browser/stage. The tabs are those of one tab group in the
// user's browser: the app opens its tabs there, in the background, and the
// user can drag a tab of their own into the group to hand it over, or one
// out of it to take it back. The tab strip is the terminal surface's
// (PanelTabs). The + does not open a tab in the browser: it puts a "new
// tab" in the strip that exists only here, and the browser tab is opened
// with the address once one is entered, so no blank tabs are left in the
// user's browser. With no tabs at all that new tab is simply there (and,
// being the only one, cannot be closed). The tabs are the browser's, so every chat session
// shows the same ones. A page the agent asks to show (lib/servers) opens
// here as a tab, and a stopped server leaves its tab where it is, with a
// note.

/** The strip's id for the tab that is not in the browser yet. */
const NEW_TAB = "new";

function tabLabel(tab: BrowserTab): string {
  if (tab.title !== "") return tab.title;
  try {
    const host = new URL(tab.url).host;
    if (host !== "") return host;
  } catch {
    // not a URL
  }
  return "New tab";
}

/** The picture of the tab on screen. The browser sends it only while this
 *  is mounted and the window not hidden. */
function Stage() {
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (root.current === null) return;
    const stage = new StreamStage(root.current);
    stage.setStatus(browserStatus.get());
    const sub = browserStatus.subscribe((status) => stage.setStatus(status));
    let stop: (() => void) | null = null;
    const sync = () => {
      const isShown = document.visibilityState === "visible";
      if (isShown && stop === null) stop = watchBrowser(stage);
      else if (!isShown && stop !== null) {
        stop();
        stop = null;
      }
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      document.removeEventListener("visibilitychange", sync);
      stop?.();
      sub.unsubscribe();
      stage.destroy();
    };
  }, []);
  return <div ref={root} className="browser-stage" />;
}

function Notice({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children?: ReactNode;
}) {
  return (
    <Empty className="h-full">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <GlobeIcon />
        </EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{description}</EmptyDescription>
      </EmptyHeader>
      {children && <EmptyContent>{children}</EmptyContent>}
    </Empty>
  );
}

/** Not in the Chrome Web Store yet: each release has it as a zip. */
const EXTENSION_ZIP =
  "https://github.com/thinkite/thinkite/releases/latest/download/thinkite-browser-extension.zip";

/** In place of the panel while no browser is connected. */
function ConnectBrowser() {
  return (
    <Notice
      title="Use your browser here"
      description="See the tabs of your own Chrome or Edge in Thinkite, signed in as you are there."
    >
      <Button
        nativeButton={false}
        render={<a href={EXTENSION_ZIP} target="_blank" rel="noreferrer" />}
      >
        Download extension
      </Button>
      <ol className="list-decimal space-y-1 pl-5 text-left text-muted-foreground">
        <li>Unzip the download</li>
        <li>
          Open <span className="select-all">chrome://extensions</span> and turn
          on Developer mode
        </li>
        <li>Click Load unpacked and choose the unzipped folder</li>
      </ol>
      <p className="text-muted-foreground">
        Already installed? Open that browser.
      </p>
    </Notice>
  );
}

/** The user's own use of the panel does not need it. */
function AgentSwitch() {
  const [isOn, turn] = useAppSetting("/api/agent-browser");
  if (isOn === undefined) return null;
  return (
    <Field orientation="horizontal" className="text-left">
      <FieldContent>
        <FieldLabel htmlFor="agent-browser">
          Let the agent use your browser
        </FieldLabel>
        <FieldDescription>
          It can open pages and act in them, signed in as you
        </FieldDescription>
      </FieldContent>
      <Switch
        id="agent-browser"
        checked={isOn}
        onCheckedChange={(on) => turn(on)}
      />
    </Field>
  );
}

export function BrowserPanel({ directory }: { directory: string }) {
  const { link, tabs, activeTabId } = useSelector(browserStatus);
  const isReady = link === "ready";
  // The new tab of the +: "typing" until an address is entered, "opening"
  // until the browser's tab for it is the one on screen.
  const [pending, setPending] = useState<"typing" | "opening" | null>(null);
  const isNew = isReady && (pending !== null || tabs.length === 0);
  // The browser lists the tab it opened a moment before it is the one on
  // screen: the new tab leaves the strip as soon as its own tab is there.
  const [tabsBefore, setTabsBefore] = useState(0);
  const hasNewTab =
    isNew && !(pending === "opening" && tabs.length > tabsBefore);
  const onScreen = tabs.find((t) => t.tabId === activeTabId);
  // The tab the address row is about: none while the new tab is in front.
  const current = isNew ? undefined : onScreen;
  const [draft, setDraft] = useState<string | null>(null);
  const address = useRef<HTMLInputElement>(null);
  const servers = useServers(directory);
  const stopped =
    current === undefined ? undefined : stoppedServerAt(servers, current.url);

  useEffect(() => connectBrowser(), []);

  // The browser opened the tab that was asked for (or another came to the
  // front meanwhile): the new tab has done its work.
  const opened = useRef(activeTabId);
  useEffect(() => {
    if (opened.current === activeTabId) return;
    opened.current = activeTabId;
    setPending((p) => (p === "opening" ? null : p));
  }, [activeTabId]);

  if (!isDesktopShell)
    return (
      <Notice
        title="Browser"
        description="Pages open in the Thinkite app, not in a browser tab."
      />
    );

  if (link === "no-extension") return <ConnectBrowser />;

  const newTab = () => {
    setDraft(null);
    setPending("typing");
    address.current?.focus();
  };
  const go = (text: string) => {
    if (current === undefined) {
      // Nothing to open yet: no blank tab is put in the browser.
      if (text.trim() === "") return;
      setDraft(null);
      setPending(isNew ? "opening" : null);
      setTabsBefore(tabs.length);
      openBrowserTab(addressToUrl(text));
      return;
    }
    setDraft(null);
    navigateBrowser("goto", addressToUrl(text));
  };

  const iconButton = (
    label: string,
    Icon: typeof GlobeIcon,
    onClick: () => void,
  ) => (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={label}
            disabled={current === undefined}
            onClick={onClick}
          />
        }
      >
        <Icon />
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="h-10 shrink-0 border-b px-2">
        <PanelTabs
          label="Pages"
          tabs={[
            ...tabs.map((tab) => ({
              id: String(tab.tabId),
              label: tabLabel(tab),
              icon: <GlobeIcon />,
              closeLabel: "Close tab",
              panelId: "browser-page",
            })),
            ...(hasNewTab
              ? [
                  {
                    id: NEW_TAB,
                    label: "New tab",
                    icon: <GlobeIcon />,
                    closeLabel: tabs.length === 0 ? undefined : "Close tab",
                    panelId: "browser-page",
                  },
                ]
              : []),
          ]}
          activeId={
            hasNewTab
              ? NEW_TAB
              : current === undefined
                ? undefined
                : String(current.tabId)
          }
          onSelect={(id) => {
            if (id === NEW_TAB) return;
            setDraft(null);
            setPending(null);
            selectBrowserTab(Number(id));
          }}
          onClose={(id) => {
            if (id === NEW_TAB) {
              setDraft(null);
              setPending(null);
            } else closeBrowserTab(Number(id));
          }}
          onAdd={newTab}
          addLabel="New tab"
          isAddDisabled={!isReady}
        />
      </div>
      {/* Always one row high: the page is laid out at the stage's size, so
          nothing above the stage may come and go with the tab. */}
      <div className="flex h-11 shrink-0 items-center gap-1 border-b px-2">
        {iconButton("Back", ArrowLeftIcon, () => navigateBrowser("back"))}
        {iconButton("Forward", ArrowRightIcon, () =>
          navigateBrowser("forward"),
        )}
        {iconButton("Reload", RotateCwIcon, () => navigateBrowser("reload"))}
        <Input
          ref={address}
          aria-label="Address"
          placeholder="Search or enter an address"
          autoComplete="off"
          spellCheck={false}
          disabled={!isReady}
          className="ml-1 h-7 min-w-0 flex-1 text-xs md:text-xs"
          value={
            draft ??
            (current === undefined || current.url === "about:blank"
              ? ""
              : current.url)
          }
          onChange={(e) => setDraft(e.target.value)}
          onFocus={(e) => e.target.select()}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Enter") go(draft ?? current?.url ?? "");
            if (e.key === "Escape") {
              setDraft(null);
              setPending(null);
            }
          }}
        />
        {iconButton("Show in your browser", ExternalLinkIcon, showInBrowser)}
      </div>
      <div
        id="browser-page"
        role="tabpanel"
        className="relative min-h-0 flex-1"
      >
        <Stage />
        {stopped !== undefined && (
          <p className="absolute inset-x-0 top-0 border-b bg-background px-3 py-2 text-sm text-muted-foreground">
            {stopped.name} stopped
          </p>
        )}
        {current === undefined && (
          <div className="absolute inset-0 bg-background">
            {isNew && (
              <Notice
                title="New tab"
                description={
                  tabs.length === 0
                    ? "Enter an address above. Pages here are tabs of your own browser, signed in as you are there."
                    : "Enter an address above, or drag a tab of yours into the browser's 🪁 Thinkite group."
                }
              >
                <AgentSwitch />
              </Notice>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
