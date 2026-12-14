import { PlusIcon, XIcon } from "lucide-react";
import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useEffect,
  useRef,
} from "react";

// A side panel's tab strip, drawn here rather than with Astryx's TabList:
// that tab is a button, so it cannot hold a close button of its own. The
// look is after t3code's right-panel tabs (pills, + right after the last
// tab, the strip scrolls when it is full). Each tab is two buttons side by
// side: the title, which also covers the pill's padding, and the close
// button at the pill's end. The close button is at the end, not at the
// start: a second press on + then lands on the new tab's title, not on its
// close button. A middle click anywhere on a tab closes it; a mouse wheel
// over a full strip scrolls it.

export type PanelTab = {
  id: string;
  label: string;
  /** Drawn 12px wide before the title. */
  icon: ReactNode;
  /** What closing does, e.g. "Close tab". A tab without it cannot be
   *  closed and has no close button. */
  closeLabel?: string;
  /** The id of the element this tab shows. */
  panelId?: string;
};

const TAB_BUTTON =
  "cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-accent)]";

function isMiddle(event: MouseEvent): boolean {
  return event.button === 1;
}

function titleButton(strip: HTMLElement | null, id: string) {
  return strip?.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(id)}"]`);
}

export function PanelTabs({
  label,
  tabs,
  activeId,
  onSelect,
  onClose,
  onAdd,
  addLabel,
  isAddDisabled = false,
}: {
  /** Names the strip for assistive technology, e.g. "Pages". */
  label: string;
  tabs: PanelTab[];
  activeId: string | undefined;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onAdd: () => void;
  addLabel: string;
  isAddDisabled?: boolean;
}) {
  const strip = useRef<HTMLDivElement>(null);
  // The selected tab is kept in view, also when it is a new one.
  const tabCount = tabs.length;
  useEffect(() => {
    if (activeId === undefined || tabCount === 0) return;
    titleButton(strip.current, activeId)?.parentElement?.scrollIntoView({
      block: "nearest",
      inline: "nearest",
    });
  }, [activeId, tabCount]);

  // A mouse wheel turns one way only, so over a full strip it moves the tabs
  // sideways. A trackpad's sideways swipe is left to the browser. (Not
  // React's onWheel: that listener is passive and could not keep the wheel
  // from also scrolling whatever is behind the strip.)
  useEffect(() => {
    const el = strip.current;
    if (el === null) return;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.deltaY === 0) return;
      if (Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
      if (el.scrollWidth <= el.clientWidth) return;
      event.preventDefault();
      el.scrollLeft += event.deltaY;
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const onKeyDown = (event: KeyboardEvent, index: number) => {
    const step =
      event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (step === 0 || tabs.length < 2) return;
    event.preventDefault();
    const next = tabs[(index + step + tabs.length) % tabs.length];
    if (next === undefined) return;
    onSelect(next.id);
    titleButton(strip.current, next.id)?.focus();
  };

  // A middle press must not start the browser's own scrolling; the release
  // closes the tab.
  const middle = (id: string) => ({
    onMouseDown: (event: MouseEvent) => {
      if (isMiddle(event)) event.preventDefault();
    },
    onAuxClick: (event: MouseEvent) => {
      if (!isMiddle(event)) return;
      event.preventDefault();
      onClose(id);
    },
  });

  return (
    <div className="flex h-full min-w-0 items-center gap-1">
      <div
        ref={strip}
        role="tablist"
        aria-label={label}
        className="panel-tabs-scroll flex min-w-0 items-center gap-1"
      >
        {tabs.map((tab, index) => {
          const isActive = tab.id === activeId;
          return (
            <div
              key={tab.id}
              className={`group/tab relative isolate flex h-7 max-w-44 shrink-0 items-center gap-1 rounded-md pl-2 text-xs ${
                tab.closeLabel === undefined ? "pr-2" : "pr-1"
              } ${
                isActive
                  ? "bg-[var(--color-overlay-pressed)] text-[var(--color-text-primary)]"
                  : "text-[var(--color-text-secondary)] hover:bg-[var(--color-overlay-hover)] hover:text-[var(--color-text-primary)]"
              }`}
            >
              <button
                type="button"
                role="tab"
                aria-selected={isActive}
                aria-controls={tab.panelId}
                tabIndex={isActive ? 0 : -1}
                data-tab-id={tab.id}
                title={tab.label}
                className={`${TAB_BUTTON} flex min-w-0 items-center gap-1.5 rounded-md before:absolute before:inset-0 before:-z-10 before:rounded-md`}
                onClick={() => onSelect(tab.id)}
                onKeyDown={(event) => onKeyDown(event, index)}
                {...(tab.closeLabel === undefined ? {} : middle(tab.id))}
              >
                <span className="flex size-3 shrink-0 items-center justify-center [&>svg]:size-3">
                  {tab.icon}
                </span>
                <span className="truncate">{tab.label}</span>
              </button>
              {tab.closeLabel === undefined ? null : (
                <button
                  type="button"
                  aria-label={`${tab.closeLabel}: ${tab.label}`}
                  title={tab.closeLabel}
                  tabIndex={isActive ? 0 : -1}
                  className={`${TAB_BUTTON} flex size-5 shrink-0 items-center justify-center rounded hover:bg-[var(--color-overlay-pressed)] focus-visible:opacity-100 group-hover/tab:opacity-100 [&>svg]:size-3 ${
                    isActive ? "" : "opacity-0"
                  }`}
                  onClick={() => onClose(tab.id)}
                  {...middle(tab.id)}
                >
                  <XIcon />
                </button>
              )}
            </div>
          );
        })}
      </div>
      <button
        type="button"
        aria-label={addLabel}
        title={addLabel}
        disabled={isAddDisabled}
        className={`${TAB_BUTTON} flex size-7 shrink-0 items-center justify-center rounded-md text-[var(--color-text-secondary)] hover:bg-[var(--color-overlay-hover)] hover:text-[var(--color-text-primary)] disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent [&>svg]:size-3.5`}
        onClick={onAdd}
      >
        <PlusIcon />
      </button>
    </div>
  );
}
