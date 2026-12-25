import type { Computer, ComputerKind } from "@thinkite/protocol";
import type { ImageRequireSource } from "react-native";

// How a computer is told apart at a glance: what it is, in a color of its
// own. The pictures come from scripts/computer-icons.mjs.
const ICONS: Record<ComputerKind, ImageRequireSource[]> = {
  laptop: [
    require("../../assets/images/computers/laptop-purple.png"),
    require("../../assets/images/computers/laptop-teal.png"),
    require("../../assets/images/computers/laptop-orange.png"),
    require("../../assets/images/computers/laptop-pink.png"),
    require("../../assets/images/computers/laptop-brown.png"),
    require("../../assets/images/computers/laptop-indigo.png"),
  ],
  "all-in-one": [
    require("../../assets/images/computers/all-in-one-purple.png"),
    require("../../assets/images/computers/all-in-one-teal.png"),
    require("../../assets/images/computers/all-in-one-orange.png"),
    require("../../assets/images/computers/all-in-one-pink.png"),
    require("../../assets/images/computers/all-in-one-brown.png"),
    require("../../assets/images/computers/all-in-one-indigo.png"),
  ],
  mini: [
    require("../../assets/images/computers/mini-purple.png"),
    require("../../assets/images/computers/mini-teal.png"),
    require("../../assets/images/computers/mini-orange.png"),
    require("../../assets/images/computers/mini-pink.png"),
    require("../../assets/images/computers/mini-brown.png"),
    require("../../assets/images/computers/mini-indigo.png"),
  ],
  desktop: [
    require("../../assets/images/computers/desktop-purple.png"),
    require("../../assets/images/computers/desktop-teal.png"),
    require("../../assets/images/computers/desktop-orange.png"),
    require("../../assets/images/computers/desktop-pink.png"),
    require("../../assets/images/computers/desktop-brown.png"),
    require("../../assets/images/computers/desktop-indigo.png"),
  ],
  server: [
    require("../../assets/images/computers/server-purple.png"),
    require("../../assets/images/computers/server-teal.png"),
    require("../../assets/images/computers/server-orange.png"),
    require("../../assets/images/computers/server-pink.png"),
    require("../../assets/images/computers/server-brown.png"),
    require("../../assets/images/computers/server-indigo.png"),
  ],
};

/** The same pictures, grayed out. A menu does not do that to an image that
 *  has its own color. */
const OFFLINE_ICONS: Record<ComputerKind, ImageRequireSource> = {
  laptop: require("../../assets/images/computers/laptop-offline.png"),
  "all-in-one": require("../../assets/images/computers/all-in-one-offline.png"),
  mini: require("../../assets/images/computers/mini-offline.png"),
  desktop: require("../../assets/images/computers/desktop-offline.png"),
  server: require("../../assets/images/computers/server-offline.png"),
};

export function offlineComputerIcon({ kind }: Computer): ImageRequireSource {
  return OFFLINE_ICONS[kind] ?? OFFLINE_ICONS.server;
}

export function computerIcon({ kind, color }: Computer): ImageRequireSource {
  // A kind from a newer service is not in the table.
  const colors = ICONS[kind] ?? ICONS.server;
  return colors[color % colors.length] as ImageRequireSource;
}
