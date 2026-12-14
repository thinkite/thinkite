import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { useSelector } from "@tanstack/react-store";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  ExternalLinkIcon,
  GlobeIcon,
  PlusIcon,
  RotateCwIcon,
  XIcon,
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

// The browser surface: tabs of the user's own browser, signed in as they
// are there. The Thinkite extension in that browser holds the tabs and
// streams the one on screen; the picture and the input going back are
// components/browser/stage. A tab is either one the app opened (in the
// background of the user's browser) or one the user lent from there with
// the extension's toolbar button. The tab strip works as the terminal
// surface's does: × and + at its end, + always last. The tabs are the
// browser's, so every chat session shows the same ones. A page the agent
// asks to show (lib/previews) opens here as a tab, and a stopped server
// leaves its tab where it is, with a note.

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
  const current = tabs.find((t) => t.tabId === activeTabId);
  const [draft, setDraft] = useState<string | null>(null);
  const previews = usePreviews(directory);
  const stopped =
    current === undefined ? undefined : stoppedServerAt(previews, current.url);

  useEffect(() => connectBrowser(), []);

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

  const isReady = link === "ready";
  const go = (text: string) => {
    setDraft(null);
    const url = addressToUrl(text);
    if (current === undefined) openBrowserTab(url);
    else navigateBrowser("goto", url);
  };

  const iconButton = (
    label: string,
    icon: typeof PlusIcon,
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
      <div className="flex h-10 shrink-0 items-center gap-1 border-b border-[var(--color-border)] px-2">
        <div className="min-w-0 flex-1">
          {tabs.length > 0 && current !== undefined ? (
            <TabList
              aria-label="Pages"
              role="tablist"
              size="sm"
              value={String(current.tabId)}
              onChange={(v) => {
                setDraft(null);
                selectBrowserTab(Number(v));
              }}
            >
              {tabs.map((tab) => (
                <Tab
                  key={tab.tabId}
                  value={String(tab.tabId)}
                  label={tabLabel(tab)}
                  panelId="browser-page"
                  className="max-w-40"
                />
              ))}
            </TabList>
          ) : null}
        </div>
        {/* As in the terminal surface: + stays last, × comes and goes to
            its left. */}
        {current !== undefined
          ? iconButton(
              current.created ? "Close tab" : "Give this tab back",
              XIcon,
              () => closeBrowserTab(current.tabId),
            )
          : null}
        {iconButton("New tab", PlusIcon, () => openBrowserTab(), !isReady)}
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
        <div className="min-w-0 flex-1">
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
              if (e.key === "Escape") setDraft(null);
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
            {link === "ready" ? (
              <EmptyState
                title="No pages"
                description="Open a page here, or lend a tab from your browser with the Thinkite button in its toolbar."
                icon={<Icon icon={GlobeIcon} size="lg" color="secondary" />}
                actions={
                  <Button
                    label="New tab"
                    size="sm"
                    onClick={() => openBrowserTab()}
                  />
                }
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
