import { StyleSheet, View } from "react-native";
import Animated, {
  useAnimatedStyle,
  withDelay,
  withTiming,
} from "react-native-reanimated";
import { useDrawerUI } from "@/lib/drawer-ui";

/**
 * Blanks a screen's content while the drawer closes toward a session picked in
 * the sidebar. Goes last in the screen, under its header. The drawer starts to
 * move before the route swap lands, so without it the session being left would
 * slide in with the drawer and be replaced on the way. It then fades: the chat
 * mounts once the drawer has landed, and takes about the delay to lay out.
 */
export function DrawerCover() {
  const covered = useDrawerUI().transitioningSessionId !== null;
  const fade = useAnimatedStyle(() => ({
    opacity: covered ? 1 : withDelay(120, withTiming(0, { duration: 200 })),
  }));
  return (
    <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, fade]}>
      <View className="flex-1 bg-white dark:bg-black" />
    </Animated.View>
  );
}
