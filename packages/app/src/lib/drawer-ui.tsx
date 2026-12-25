import { createContext, useContext } from "react";

/**
 * UI state for the session-list drawer (bare react-native-drawer-layout —
 * deliberately NOT a drawer navigator: the drawer hosts no routes, and owning
 * `open`/`transitioningSessionId` as plain React state is what lets the session
 * screen gate its heavy ChatPanel mount on the close animation with zero
 * timers, params, or navigation-event plumbing. Provided by the (drawer) group
 * layout.
 *
 * The context exposes `toggleDrawer` (the session + new-session hamburger open
 * with it, the sidebar closes) plus `transitioningSessionId`. `open` itself
 * stays local to the layout (it drives the `<Drawer open>` prop); nothing
 * outside reads it.
 *
 * `transitioningSessionId` is the session the drawer is closing toward, set by
 * the tap on its row and cleared when the drawer has closed. While it is set:
 *   - the screens blank their content (DrawerCover);
 *   - their header has that session's title already;
 *   - that session's screen holds back its chat, which is heavy to mount.
 * A `closing` boolean would not do: the title needs to know which session.
 */
export interface DrawerUI {
  /** The session the drawer is closing toward; null when it is not. */
  transitioningSessionId: string | null;
  /** Open the drawer, or close it. `toSessionId` goes with a close: which
   *  session is being navigated to, so its detail screen can gate its mount
   *  until the close lands. The new-session "+" (closes toward `/`) omits it. */
  toggleDrawer: (toSessionId?: string) => void;
}

export const DrawerUIContext = createContext<DrawerUI | null>(null);

export function useDrawerUI(): DrawerUI {
  const ctx = useContext(DrawerUIContext);
  if (ctx === null) {
    throw new Error("useDrawerUI must be used inside the (drawer) layout");
  }
  return ctx;
}
