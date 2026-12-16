import { Image } from "expo-image";

/**
 * Thinkite brand mark — the app icon (painted kite on a light blue ground) as
 * a rounded tile. The paint is too soft for plain vector shapes, so this is a
 * picture: 192 px, enough for the default size on a 3x screen. It carries its
 * own ground, so it reads identically in light and dark.
 */
export function ThinkiteMark({ size = 64 }: { size?: number }) {
  return (
    <Image
      source={require("../../assets/images/thinkite-mark.png")}
      style={{ width: size, height: size, borderRadius: (size * 80) / 360 }}
    />
  );
}
