import { requireNativeModule } from "expo";

/** Answers a question with the encryption that is in Rust: see
 *  `packages/server/circle/phone`. */
export const circle = (question: string): Promise<string> =>
  requireNativeModule<{ reply(question: string): Promise<string> }>(
    "Circle",
  ).reply(question);
