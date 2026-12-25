import { router, Slot } from "expo-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Platform, useColorScheme, View } from "react-native";
import { Drawer } from "react-native-drawer-layout";
import { SessionListSidebar } from "@/components/session-list-sidebar";
import { account } from "@/lib/account-instance";
import { DrawerUIContext } from "@/lib/drawer-ui";
import { haptics } from "@/lib/haptics";

const CARD_RADIUS = Platform.OS === "ios" ? 53 : 0;

/** The drawer offers the account's computers: read them as it opens. */
function refreshComputers(): void {
  account.refresh().catch(() => undefined);
}

/**
 * Drawer layout — wraps the session screens with a sidebar (the session
 * list + user pill). Modeled on Claude iOS / ChatGPT iOS: tap a session in
 * sidebar → switch active screen, tap "+" → switch back to /session (the
 * new-session create page).
 *
 * Bare `react-native-drawer-layout`, deliberately NOT a drawer navigator:
 * the drawer hosts no routes (its sole child is one screen group), and the
 * navigator hid `open` inside navigation state — the close animation could
 * only be observed via parent-navigator event listeners with no queryable
 * "is animating" (which forced a safety timeout in the session screen's mount
 * gate). As a plain React `transitioningSessionId` (set in toggleDrawer, cleared
 * by the screen that arrives) the gate is exact, and `open` drives the
 * commit-point haptics below. Visuals are identical — the navigator was a thin
 * wrapper around this same component.
 *
 * Sole child is the `(stack)` group (see ./(stack)/_layout.tsx) — its
 * inner Stack contains both the new-session page (`index` → URL `/`) and
 * the detail page (`session/[sessionID]` → URL `/session/<id>`). All
 * app navigation happens inside that Stack via `router.replace`. The
 * `(stack)` group is invisible in URLs, so cold launch lands on `/` (the
 * new-session page) directly without any redirect.
 *
 * `drawerType: "back"` — the drawer sits behind and the main content
 * slides right to reveal it. Combined with the rounded-card wrapper View
 * (borderRadius + boxShadow — the former navigator `sceneStyle`) the main
 * content reads as a card floating over the sidebar, à la chat-template.
 * The drawer width controls how much card peek remains; at "100%" the
 * card slides fully off-screen when open (no peek), so use < 100% for the
 * persistent-card look.
 *
 * `swipeEdgeWidth: 120` — leftmost 120pt is swipe-to-open hot zone. Wide
 * enough to feel responsive but bounded so it doesn't fight horizontal-
 * scroll content (the diff/code webview) in the main pane.
 *
 * Settings + other modal routes live at the ROOT Stack level (one level
 * above this Drawer), so `router.push("/settings")` slides up modally OVER
 * the entire drawer + main content.
 */
export default function DrawerLayout() {
  const scheme = useColorScheme() ?? "light";
  const [open, setOpen] = useState(false);
  const [shownSessionId, setShownSessionId] = useState<string | null>(null);
  const [transitioningSessionId, setTransitioningSessionId] = useState<
    string | null | undefined
  >(undefined);

  // Opens or closes. The id is set in the same batch as `open`, so that the
  // screen being left is blank, under the new title, before anything moves; see
  // DrawerUI for what it does. A close by swipe or by a tap beside the drawer
  // has none.
  //
  // Haptics fire when `open` flips (here, or at a swipe's release in
  // onOpen/onClose), not at the drawer's transition events, which come late.
  //
  // It takes nothing from the render, so it keeps its identity: a new one would
  // have the sidebar render its whole list again in the commit the close starts
  // from.
  const toggleDrawer = useCallback((toSessionId?: string | null) => {
    haptics.drawerToggle();
    setTransitioningSessionId(toSessionId);
    setOpen((isOpen) => !isOpen);
  }, []);

  const onArrive = useCallback((sessionId: string | null) => {
    setShownSessionId(sessionId);
    setTransitioningSessionId(undefined);
  }, []);

  // However it was opened.
  useEffect(() => {
    if (open) refreshComputers();
  }, [open]);

  const drawerUI = useMemo(
    () => ({
      currentSessionId:
        transitioningSessionId === undefined
          ? shownSessionId
          : transitioningSessionId,
      transitioningSessionId,
      toggleDrawer,
      onArrive,
    }),
    [shownSessionId, transitioningSessionId, toggleDrawer, onArrive],
  );

  return (
    <DrawerUIContext.Provider value={drawerUI}>
      <Drawer
        open={open}
        onOpen={() => {
          // Gesture-driven open commits here, at release (programmatic open
          // came through toggleDrawer where `open` is already true — and the
          // mount/resync echoes arrive with `open` unchanged — so the
          // state-change check dedupes all of them). Clear the transitioning id
          // too: a swipe that reverses an in-flight close means we're opening now.
          if (!open) haptics.drawerToggle();
          setTransitioningSessionId(undefined);
          setOpen(true);
        }}
        onClose={() => {
          // Gesture / overlay-tap dismissals land here. They deliberately do
          // NOT set a transitioning id — the current session stays mounted, so
          // gating it would only flicker ChatPanel back to loading. A
          // navigation-coupled close already recorded its id in toggleDrawer.
          if (open) haptics.drawerToggle();
          setOpen(false);
        }}
        onTransitionEnd={(isClosing) => {
          // Not at an open's end: that event can arrive after a row was already
          // tapped, and would swap the screen in the middle of the close (seen
          // on device 2026-06-12: the drawer froze half-open).
          if (!isClosing || transitioningSessionId === undefined) return;
          if (transitioningSessionId === null) {
            router.replace("/");
          } else {
            router.replace({
              pathname: "/session/[sessionID]",
              params: { sessionID: transitioningSessionId },
            });
          }
        }}
        drawerType="back"
        overlayStyle={{ backgroundColor: "transparent" }}
        drawerStyle={{
          width: "88%",
          backgroundColor: scheme === "dark" ? "#000000" : "#ffffff",
        }}
        swipeEdgeWidth={120}
        renderDrawerContent={() => <SessionListSidebar drawerOpen={open} />}
      >
        <View
          style={{
            flex: 1,
            borderRadius: CARD_RADIUS,
            borderCurve: "continuous",
            overflow: "hidden",
            boxShadow: "0px 0px 16px rgba(0,0,0,0.15)",
          }}
        >
          <Slot />
        </View>
      </Drawer>
    </DrawerUIContext.Provider>
  );
}
