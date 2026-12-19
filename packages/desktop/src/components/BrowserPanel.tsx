import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { useSelector } from "@tanstack/react-store";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  ExternalLinkIcon,
  GlobeIcon,
  RotateCwIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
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
} from "../lib/browser";
import { isDesktopShell } from "../lib/desktop-shell";
import { stoppedServerAt, usePreviews } from "../lib/previews";
import { StreamStage } from "./browser/stage";
import { PanelTabs } from "./PanelTabs";

// The browser surface: tabs of the user's own browser, signed in as they
// are there. The Thinkite extension in that browser holds the tabs and
// streams the one on screen; the picture and the input going back are
// components/browser/stage. The tabs are those of one tab group in the
// user's browser: the app opens its tabs there, in the background, and the
// user can drag a tab of their own into the group to hand it over, or one
// out of it to take it back. The tab strip is the terminal surface's
// (PanelTabs). The + does not open a tab in the browser: it puts a "new
// tab" in the strip that exists only here, and the browser tab is opened
// with the address once one is entered, so no blank tabs are left in the
// user's browser. With no tabs at all that new tab is simply there (and,
// being the only one, cannot be closed). The tabs are the browser's, so every chat session
// shows the same ones. A page the agent asks to show (lib/previews) opens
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

/** The picture of the tab on screen. Frames are asked for only while this
 *  is mounted and `isVisible`. */
function Stage({ isVisible }: { isVisible: boolean }) {
  const root = useRef<HTMLDivElement>(null);
  const stage = useRef<StreamStage | null>(null);

  useEffect(() => {
    if (root.current === null) return;
    const s = new StreamStage(root.current);
    stage.current = s;
    s.setStatus(browserStatus.get());
    const sub = browserStatus.subscribe((status) => s.setStatus(status));
    return () => {
      sub.unsubscribe();
      stage.current = null;
      s.destroy();
    };
  }, []);

  // Watching = the panel is the surface on screen and the window is not
  // hidden. Otherwise the browser encodes nothing.
  useEffect(() => {
    if (!isVisible || stage.current === null) return;
    const s = stage.current;
    let stop: (() => void) | null = null;
    const sync = () => {
      const shown = document.visibilityState === "visible";
      if (shown && stop === null) stop = watchBrowser(s);
      else if (!shown && stop !== null) {
        stop();
        stop = null;
      }
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      document.removeEventListener("visibilitychange", sync);
      stop?.();
    };
  }, [isVisible]);

  return <div ref={root} className="browser-stage" />;
}

export function BrowserPanel({
  directory,
  isVisible,
}: {
  directory: string;
  /** The panel is the surface on screen (it stays mounted when not). */
  isVisible: boolean;
}) {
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
  const addressRow = useRef<HTMLDivElement>(null);
  const previews = usePreviews(directory);
  const stopped =
    current === undefined ? undefined : stoppedServerAt(previews, current.url);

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
      <div className="flex h-full items-center justify-center p-4">
        <EmptyState
          title="Browser"
          description="Pages open in the Thinkite app, not in a browser tab."
          icon={<Icon icon={GlobeIcon} size="lg" color="secondary" />}
          isCompact
        />
      </div>
    );

  const newTab = () => {
    setDraft(null);
    setPending("typing");
    addressRow.current?.querySelector("input")?.focus();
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
    icon: typeof GlobeIcon,
    onClick: () => void,
    isDisabled = false,
  ) => (
    <Button
      label={label}
      tooltip={label}
      icon={<Icon icon={icon} size="sm" />}
      isIconOnly
      variant="ghost"
      size="sm"
      isDisabled={isDisabled}
      onClick={onClick}
    />
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="h-10 shrink-0 border-b border-[var(--color-border)] px-2">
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
      <div className="flex h-11 shrink-0 items-center gap-1 border-b border-[var(--color-border)] px-2">
        {iconButton(
          "Back",
          ArrowLeftIcon,
          () => navigateBrowser("back"),
          current === undefined,
        )}
        {iconButton(
          "Forward",
          ArrowRightIcon,
          () => navigateBrowser("forward"),
          current === undefined,
        )}
        {iconButton(
          "Reload",
          RotateCwIcon,
          () => navigateBrowser("reload"),
          current === undefined,
        )}
        <div ref={addressRow} className="min-w-0 flex-1">
          <TextInput
            label="Address"
            isLabelHidden
            size="sm"
            width="100%"
            placeholder="Search or enter an address"
            isDisabled={!isReady}
            value={
              draft ??
              (current === undefined || current.url === "about:blank"
                ? ""
                : current.url)
            }
            onChange={setDraft}
            onFocus={(e) => (e.target as HTMLInputElement).select()}
            onEnter={() => go(draft ?? current?.url ?? "")}
            onKeyDown={(e) => {
              if (e.key !== "Escape") return;
              setDraft(null);
              setPending(null);
            }}
            autoComplete="off"
          />
        </div>
        {iconButton(
          "Show in your browser",
          ExternalLinkIcon,
          showInBrowser,
          current === undefined,
        )}
      </div>
      <div
        id="browser-page"
        role="tabpanel"
        className="relative min-h-0 flex-1"
      >
        <Stage isVisible={isVisible} />
        {stopped !== undefined ? (
          <div className="absolute inset-x-0 top-0 border-b border-[var(--color-border)] bg-[var(--color-background-surface)] px-3 py-2">
            <Text size="sm" color="secondary">
              {`${stopped.name} stopped`}
            </Text>
          </div>
        ) : null}
        {current === undefined ? (
          <div className="absolute inset-0 flex items-center justify-center bg-[var(--color-background-surface)] p-4">
            {isNew ? (
              <EmptyState
                title="New tab"
                description={
                  tabs.length === 0
                    ? "Enter an address above to open a page. Pages here are tabs of your own browser, signed in as you are there; a tab you drag into its 🪁 Thinkite group shows up here too."
                    : "Enter an address above. The tab opens in your browser once you do."
                }
                icon={<Icon icon={GlobeIcon} size="lg" color="secondary" />}
                isCompact
              />
            ) : link === "no-extension" ? (
              <EmptyState
                title="Your browser isn't connected"
                description="This panel shows tabs of your own browser, signed in as you are there. Open Chrome or Edge with the Thinkite extension installed; it connects by itself."
                icon={<Icon icon={GlobeIcon} size="lg" color="secondary" />}
                isCompact
              />
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
