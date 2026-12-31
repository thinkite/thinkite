// What goes on after the app has quit. The server works without it, so by
// default everything does: chats, and the user's other devices. The first
// time, the user is asked; later it is a switch in Settings.

import { t } from "@lingui/core/macro";
import { app, dialog } from "electron";
import { Setting } from "./setting";

const keepRunning = new Setting("background.json", "keepRunning");

export const keepsRunning = (): boolean => keepRunning.get() ?? true;

export const setKeepRunning = (on: boolean): void => keepRunning.set(on);

/** Asks the user the first time. False when they'd rather not quit. */
export async function mayQuit(): Promise<boolean> {
  if (keepRunning.get() !== undefined) return true;
  app.focus({ steal: true });
  const { response } = await dialog.showMessageBox({
    message: t`Keep Thinkite running in the background?`,
    // Measured on a Mac at rest, with five chats and remote control on: 25 MB.
    detail: t`Chats keep going and your phone can still connect. Uses under 30 MB of memory. Change this in Settings › General.`,
    buttons: [t`Keep Running`, t`Stop Everything`, t`Cancel`],
    defaultId: 0,
    cancelId: 2,
  });
  if (response === 2) return false;
  keepRunning.set(response === 0);
  return true;
}
