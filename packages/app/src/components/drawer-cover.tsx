import { View } from "react-native";
import { useDrawerUI } from "@/lib/drawer-ui";

/**
 * Blanks a screen's content while the drawer closes toward another one picked
 * in the sidebar. Goes last in the screen, under its header. The route is
 * swapped once the drawer has closed, so without it the session being left
 * would slide in and then be replaced.
 */
export function DrawerCover() {
  if (useDrawerUI().transitioningSessionId === undefined) return null;
  return (
    <View
      pointerEvents="none"
      className="absolute inset-0 bg-white dark:bg-black"
    />
  );
}
