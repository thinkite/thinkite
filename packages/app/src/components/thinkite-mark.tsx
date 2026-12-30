import { Image } from "expo-image";
import { View } from "react-native";

/**
 * Thinkite brand mark: the app icon as a rounded tile, with the shadow that it
 * has on the Mac. The light on the kite is too soft for plain vector shapes, so
 * this is a picture: 192 px, enough for the default size on a 3x screen. It
 * carries its own sky, so it is the same in light and dark.
 */
export function ThinkiteMark({ size = 64 }: { size?: number }) {
  return (
    <View
      style={{
        width: size,
        borderRadius: size * 0.225,
        boxShadow: "0 1px 2px rgba(0,0,0,0.08), 0 4px 12px rgba(0,0,0,0.14)",
      }}
    >
      <Image
        source={require("../../assets/images/thinkite-mark.png")}
        style={{ width: size, height: size }}
      />
    </View>
  );
}
