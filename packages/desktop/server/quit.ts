// What goes on after the app has quit. The server works without it, so by
// default everything does: chats, and the user's other devices. The first
// time, the user is asked; later it is a switch in Settings.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { app, dialog } from "electron";

/** The answer; none until the user has given one. */
let answer: boolean | undefined;
let isRead = false;

const file = () => join(app.getPath("userData"), "background.json");

function read(): boolean | undefined {
  if (isRead) return answer;
  isRead = true;
  try {
    const { keepRunning } = JSON.parse(readFileSync(file(), "utf8")) as {
      keepRunning?: unknown;
    };
    if (typeof keepRunning === "boolean") answer = keepRunning;
  } catch {
    // Not asked yet.
  }
  return answer;
}

export const keepsRunning = (): boolean => read() ?? true;

export function setKeepRunning(on: boolean): void {
  isRead = true;
  answer = on;
  try {
    writeFileSync(file(), JSON.stringify({ keepRunning: on }));
  } catch (e) {
    console.warn("[desktop] the background setting is not saved:", e);
  }
}

/** Asks the user the first time. False when they'd rather not quit. */
export async function mayQuit(): Promise<boolean> {
  if (read() !== undefined) return true;
  app.focus({ steal: true });
  const { response } = await dialog.showMessageBox({
    message: "Keep Thinkite running in the background?",
    // Measured on a Mac at rest, with five chats and remote control on: 25 MB.
    detail:
      "Your chats keep going and your phone can connect at any time. It usually takes less than 30 MB of memory. You can change this in Settings › General.",
    buttons: ["Keep Running", "Stop Everything", "Cancel"],
    defaultId: 0,
    cancelId: 2,
  });
  if (response === 2) return false;
  setKeepRunning(response === 0);
  return true;
}
