import { useLingui } from "@lingui/react/macro";
import { useSession } from "@thinkite/client/react";
import { createContext, useContext } from "react";
import { chatStore } from "@/lib/client";

/**
 * UI state for the session-list drawer (bare react-native-drawer-layout —
 * deliberately NOT a drawer navigator: the drawer hosts no routes, and owning
 * `open`/`transitioningSessionId` as plain React state is what lets the session
 * screen gate its heavy ChatPanel mount on the close animation with zero
 * timers, params, or navigation-event plumbing. Provided by the (drawer) group
 * layout.
 *
 * The context exposes `toggleDrawer` (the session + new-session hamburger open
 * with it, the sidebar closes) plus where a close is going. `open` itself stays
 * local to the layout (it drives the `<Drawer open>` prop); nothing outside
 * reads it.
 *
 * Going to another screen, the drawer closes first and the layout swaps the
 * route after: mounting a screen takes the main thread, which the animation
 * needs. From the tap until the new screen has mounted (`onArrive`),
 * `transitioningSessionId` is set, and
 *   - the sidebar marks the next session already;
 *   - the screens blank their content (DrawerCover);
 *   - their header has the next screen's title already;
 *   - the session's screen holds back its chat, which is heavy to mount.
 */
export interface DrawerUI {
  /** The session on screen, or already the one the drawer is closing toward;
   *  null for the new-session page. */
  currentSessionId: string | null;
  /** The session the drawer is closing toward, null for the new-session page;
   *  undefined when it is not on the way to another screen. */
  transitioningSessionId: string | null | undefined;
  /** Open the drawer, or close it. `toSessionId` goes with a close: the session
   *  to show after, null for the new-session page. */
  toggleDrawer: (toSessionId?: string | null) => void;
  /** Called by the two screens as they mount, whatever led to them: the session
   *  on screen, null for the new-session page. */
  onArrive: (sessionId: string | null) => void;
}

export const DrawerUIContext = createContext<DrawerUI | null>(null);

export function useDrawerUI(): DrawerUI {
  const ctx = useContext(DrawerUIContext);
  if (ctx === null) {
    throw new Error("useDrawerUI must be used inside the (drawer) layout");
  }
  return ctx;
}

/** A screen's header title: its own session's (null: the new-session page has
 *  none), or already that of the one the drawer is closing toward. */
export function useScreenTitle(sessionId: string | null): string {
  const { t } = useLingui();
  const { transitioningSessionId: next } = useDrawerUI();
  const id = next === undefined ? sessionId : next;
  const session = useSession(chatStore, id);
  return id === null ? "" : session?.title || t`New session`;
}
