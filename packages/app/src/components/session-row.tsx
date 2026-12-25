import { MenuView } from "@expo/ui/community/menu";
import { SymbolView } from "expo-symbols";
import { useState } from "react";
import { Text, View } from "react-native";
// RNGH's Pressable (native gesture recognizer), NOT RN's (JS responder): the
// row sits inside a native long-press context menu AND inside the drawer
// (horizontal swipe). RN's Pressable arbitrates in a separate system from the
// native UIContextMenuInteraction + the drawer pan, so its tap loses to the
// long-press; RNGH's recognizer is arbitrated by UIKit alongside both, so
// tap → open / long-press → menu / horizontal pan → drawer all negotiate
// cleanly. It takes no `className`, and the long-press menu leaves a fill of
// its own out of the lifted picture, so the View inside it has the styles.
import { Pressable } from "react-native-gesture-handler";
import type { OcSessionRow as SessionRowData } from "@/hooks/use-sessions";
import { getOcClient } from "@/lib/oc";

export interface SessionRowProps {
  session: SessionRowData;
  onPress?: (session: SessionRowData) => void;
  /** Whether this is the globally-selected session — gets a Claude-Desktop
   *  style rounded highlight. Driven by `useGlobalSearchParams` in the
   *  sidebar (the drawer sits outside the session screen, so the active
   *  session id is only reachable via the *global* params, not local). */
  isActive?: boolean;
}

// variableColor.iterative sweeps the ellipsis's three layers in sequence — a
// "…" shimmer that reads as "thinking / generating", matching what a running
// Claude session is doing. expo-symbols' own native symbol effect (no
// reanimated needed); only mounts on running rows.
const RUNNING_SPEC = {
  variableAnimationSpec: { iterative: true, reversing: true },
  repeating: true,
};

// Secondary gray (iOS systemGray) — reads on both schemes; the shimmer MOTION
// (not color) signals "running".
const RUNNING_COLOR = "#8E8E93";
// iOS systemOrange: a permission request or question waits on the user.
const WAITING_COLOR = "#FF9500";
// Takes the fill off the row that was pressed last; see `filled`. The menu
// reports neither opening nor closing, so the fill stays (unseen: it is the
// drawer's own color) until the next row's turn.
let unfillLast = () => {};

// The leading status glyph size.
const ICON_SIZE = 16;
// Uniform single-line row height; the `h-11` below.
const ROW_HEIGHT = 44;

/**
 * One row in the day-sectioned opencode session list. Aligned with Claude
 * Desktop: a leading status indicator + the title on a single line. NO
 * model, NO per-row timestamp (the day section header owns time context),
 * NO cwd (the detail screen's git-status bar owns project context).
 *
 * A tap opens the session; a long-press lifts the row into a native context
 * menu, whose preview is the row itself, so you can see which session you're
 * acting on. It carries "Delete session" — the documented v1 compat DELETE (no
 * v2 delete route in 1.18.30), which also evicts the cached transcript so a
 * recreated id never serves stale rows.
 *
 * The press highlight is a tone darker/lighter than the active one, so a tap
 * reads distinctly.
 *
 * Status indicator (fixed-width leading slot so the title's left edge stays
 * put across rows): waiting on the user → an orange dot; running → animated
 * `ellipsis`; idle/other → a gray dot.
 */
export function SessionRow({ session, onPress, isActive }: SessionRowProps) {
  const title = session.title || "New session";
  const isRunning = session.running;

  // The menu lifts the row as it is drawn: with no fill only its text would
  // float. Only the pressed row has one, as the lift also draws a shadow in
  // place, which a filled row below would cover.
  const [filled, setFilled] = useState(false);
  const fill = () => {
    unfillLast();
    unfillLast = () => setFilled(false);
    setFilled(true);
  };

  // The session.deleted bus event removes the row.
  const onDelete = () => {
    void getOcClient()
      .deleteSession(session.id)
      .catch((err) => {
        console.warn("[session-row] delete failed:", err);
      });
  };

  return (
    <MenuView
      shouldOpenOnLongPress
      actions={[
        {
          id: "delete",
          title: "Delete session",
          image: "trash",
          attributes: { destructive: true },
        },
      ]}
      onPressAction={onDelete}
      style={{ height: ROW_HEIGHT, width: "100%" }}
    >
      <Pressable
        style={{ width: "100%" }}
        onPressIn={fill}
        onPress={onPress ? () => onPress(session) : undefined}
      >
        {({ pressed }) => (
          <View
            className={`h-11 flex-row items-center gap-2 rounded-xl px-3 ${
              pressed
                ? "bg-gray-200 dark:bg-gray-700"
                : isActive
                  ? "bg-gray-100 dark:bg-gray-800"
                  : filled
                    ? "bg-white dark:bg-black"
                    : ""
            }`}
          >
            {/* Fixed-width status slot: the wider running ellipsis and the small idle
              dot both center here so the title never shifts horizontally. */}
            <View className="w-4 items-center justify-center">
              {session.waiting ? (
                // Waiting on the user outranks running: the turn is paused.
                <View
                  className="h-2 w-2 rounded-full"
                  style={{ backgroundColor: WAITING_COLOR }}
                />
              ) : isRunning ? (
                <SymbolView
                  name="ellipsis"
                  size={ICON_SIZE}
                  tintColor={RUNNING_COLOR}
                  animationSpec={RUNNING_SPEC}
                />
              ) : (
                <View className="h-2 w-2 rounded-full bg-gray-300 dark:bg-gray-600" />
              )}
            </View>
            <Text
              numberOfLines={1}
              className="flex-1 text-base text-black dark:text-white"
            >
              {title}
            </Text>
          </View>
        )}
      </Pressable>
    </MenuView>
  );
}
