import { plural, t } from "@lingui/core/macro";
import type { ToolDetail } from "@/lib/transcript-blocks";

/** A tool call's line: `what` it is about, dark, in the muted words around
 *  it (all of them red on failure). */
export interface ToolTitle {
  before: string;
  what: string;
  after: string;
}

/** Stands for `what` in a sentence, to be found again in any language. */
const WHAT = "\uFFFC";

/**
 * "Read chat-markdown.tsx", "Ran npm test". In the past also while it runs, by
 * design: swapping the words mid-turn reads as flicker in a virtualized list,
 * and the row settles within a couple hundred ms anyway. Failure keeps the
 * words — only the color flips. Vocabulary after claude.ai/code (2026-06-12).
 */
export function toolTitle(detail: ToolDetail, summary: string): ToolTitle {
  if (detail.type === "question") return questionTitle(detail);
  const [before = "", after] = sentence(detail, summary !== "").split(WHAT);
  return after === undefined
    ? { before, what: "", after: "" }
    : { before, what: summary, after };
}

function sentence(
  detail: Exclude<ToolDetail, { type: "question" }>,
  hasWhat: boolean,
): string {
  switch (detail.type) {
    case "bash":
      return hasWhat ? t`Ran ${WHAT}` : t`Ran a command`;
    case "read":
      return hasWhat ? t`Read ${WHAT}` : t`Read a file`;
    case "edit":
      return hasWhat ? t`Edited ${WHAT}` : t`Edited a file`;
    case "write":
      return hasWhat ? t`Created ${WHAT}` : t`Created a file`;
    case "grep":
    case "glob":
      return hasWhat ? t`Searched ${WHAT}` : t`Searched files`;
    case "agent":
      return hasWhat ? t`Ran agent ${WHAT}` : t`Ran an agent`;
    case "web_fetch":
      return hasWhat ? t`Fetched ${WHAT}` : t`Fetched a page`;
    case "web_search":
      return hasWhat ? t`Searched web ${WHAT}` : t`Searched the web`;
    case "skill":
      return hasWhat ? t`Loaded skill ${WHAT}` : t`Loaded a skill`;
    case "code":
      return hasWhat ? t`Ran code ${WHAT}` : t`Ran code`;
    case "unknown":
      return hasWhat
        ? `${t`Used ${detail.toolName}`} ${WHAT}`
        : t`Used ${detail.toolName}`;
  }
}

/** After opencode's app: "Color · Red", "Pets · Dismissed", "Answered 2
 *  questions". */
function questionTitle(
  detail: Extract<ToolDetail, { type: "question" }>,
): ToolTitle {
  const title = (before: string, what = ""): ToolTitle => ({
    before: what === "" ? before : `${before} `,
    what,
    after: "",
  });
  if (detail.waiting) return title(t`Needs your input`);
  const [only] = detail.questions;
  if (detail.questions.length === 1 && only !== undefined)
    return title(
      only.header || t`Question`,
      `· ${detail.dismissed ? t`Dismissed` : only.answer.join(", ") || t`Unanswered`}`,
    );
  return detail.dismissed
    ? title(t`Questions`, `· ${t`Dismissed`}`)
    : title(
        plural(detail.questions.length, {
          one: "Answered # question",
          other: "Answered # questions",
        }),
      );
}
