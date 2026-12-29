import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { app } from "electron";

/** A yes or no from the user that this process acts on, in a file of its own. */
export class Setting {
  private answer: boolean | undefined;
  private isRead = false;

  constructor(
    private readonly fileName: string,
    private readonly key: string,
  ) {}

  private get file(): string {
    return join(app.getPath("userData"), this.fileName);
  }

  /** None until the user has given one. */
  get(): boolean | undefined {
    if (this.isRead) return this.answer;
    this.isRead = true;
    try {
      const saved = JSON.parse(readFileSync(this.file, "utf8"))[this.key];
      if (typeof saved === "boolean") this.answer = saved;
    } catch {
      // Not asked yet.
    }
    return this.answer;
  }

  set(on: boolean): void {
    this.isRead = true;
    this.answer = on;
    try {
      writeFileSync(this.file, JSON.stringify({ [this.key]: on }));
    } catch (e) {
      console.warn(`[desktop] ${this.key} is not saved:`, e);
    }
  }
}
