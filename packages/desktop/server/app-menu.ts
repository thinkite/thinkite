// The menu at the top left of the screen. The app's own functions are not in
// it; it is there for the shortcuts, which macOS takes from this menu: without
// one, not even ⌘C copies. Electron's stand-in is English only, and has
// "Reload" and the developer tools in it for everyone.

import { t } from "@lingui/core/macro";
import { app, Menu, type MenuItemConstructorOptions } from "electron";

/** Puts it there in the app's language: again when that changes. */
export function setAppMenu(): void {
  const separator: MenuItemConstructorOptions = { type: "separator" };
  const forDevelopers: MenuItemConstructorOptions[] = [
    { role: "reload" },
    { role: "forceReload" },
    { role: "toggleDevTools" },
    separator,
  ];
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: "Thinkite",
        submenu: [
          { role: "about", label: t`About Thinkite` },
          separator,
          { role: "hide", label: t`Hide Thinkite` },
          { role: "hideOthers", label: t`Hide Others` },
          { role: "unhide", label: t`Show All` },
          separator,
          { role: "quit", label: t`Quit Thinkite` },
        ],
      },
      {
        label: t`Edit`,
        submenu: [
          {
            role: "undo",
            label: t({ message: "Undo", context: "text editing" }),
          },
          { role: "redo", label: t`Redo` },
          separator,
          { role: "cut", label: t`Cut` },
          { role: "copy", label: t`Copy` },
          { role: "paste", label: t`Paste` },
          { role: "pasteAndMatchStyle", label: t`Paste and Match Style` },
          { role: "selectAll", label: t`Select All` },
        ],
      },
      {
        label: t`View`,
        submenu: [
          ...(app.isPackaged ? [] : forDevelopers),
          { role: "resetZoom", label: t`Actual Size` },
          { role: "zoomIn", label: t`Zoom In` },
          { role: "zoomOut", label: t`Zoom Out` },
          separator,
          { role: "togglefullscreen", label: t`Toggle Full Screen` },
        ],
      },
      {
        role: "window",
        label: t`Window`,
        submenu: [
          { role: "close", label: t`Close Window` },
          { role: "minimize", label: t`Minimize` },
          { role: "zoom", label: t({ message: "Zoom", context: "window" }) },
          separator,
          { role: "front", label: t`Bring All to Front` },
        ],
      },
    ]),
  );
}
