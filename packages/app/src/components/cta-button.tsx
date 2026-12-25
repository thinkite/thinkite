// Button comes from the swift-ui entry, NOT universal: universal Button
// prepends a variant-derived `buttonStyle()` at modifier index 0, and
// SwiftUI's innermost buttonStyle wins, so glass is only reachable here.
import { Host, Text } from "@expo/ui";
import { Button } from "@expo/ui/swift-ui";
import {
  buttonStyle,
  controlSize,
  disabled as disabledModifier,
  frame,
  tint,
} from "@expo/ui/swift-ui/modifiers";

/**
 * A full-width call to action on a plain page, as iOS 26 draws it:
 * `glassProminent` for the one thing to do, `bordered` for the other one
 * (plain `glass` has nothing to refract there and all but disappears).
 */
export function CtaButton({
  label,
  onPress,
  secondary = false,
  destructive = false,
  disabled = false,
  busy = false,
}: {
  label: string;
  onPress: () => void;
  secondary?: boolean;
  destructive?: boolean;
  disabled?: boolean;
  /** Its work is under way. */
  busy?: boolean;
}) {
  return (
    <Host
      matchContents={{ vertical: true }}
      style={{ alignSelf: "stretch" }}
      ignoreSafeArea="keyboard"
    >
      <Button
        onPress={onPress}
        modifiers={[
          buttonStyle(secondary ? "bordered" : "glassProminent"),
          controlSize("extraLarge"),
          ...(destructive ? [tint("#FF3B30")] : []),
          disabledModifier(disabled || busy),
        ]}
      >
        <Text
          textStyle={{
            fontWeight: secondary ? undefined : "600",
            textAlign: "center",
          }}
          modifiers={[frame({ maxWidth: Infinity })]}
        >
          {busy ? "One moment…" : label}
        </Text>
      </Button>
    </Host>
  );
}
