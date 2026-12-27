import { getFiletypeFromFileName } from "@pierre/diffs";
import {
  codeToTokens,
  isSupportedLanguage,
  type ThemedToken,
} from "@pierre/highlights";
import dark from "@pierre/highlights/themes/github-dark";
import light from "@pierre/highlights/themes/github-light";

// The colors of the code in tool calls, with the highlighter and themes of
// the replies' code blocks (components/chat/Markdown).

export type { ThemedToken };

/** Whether a piece of a file starts within a comment: every line up to the
 *  comment's end has its star. */
function startsInComment(code: string): boolean {
  const lines = code.split("\n");
  const end = lines.findIndex((l) => l.includes("*/"));
  return (end < 0 ? lines : lines.slice(0, end + 1)).every((l) =>
    /^\s*\*/.test(l),
  );
}

/** The tokens of each line, in the colors of a language, or of the one a
 *  file's name stands for. */
export function highlight(code: string, name: string): ThemedToken[][] {
  if (startsInComment(code)) return highlight(`/*\n${code}`, name).slice(1);
  const lang = isSupportedLanguage(name) ? name : getFiletypeFromFileName(name);
  return codeToTokens(code, {
    lang: isSupportedLanguage(lang) ? lang : "text",
    themes: { light, dark },
    defaultColor: "light-dark()",
  }).tokens;
}

export interface DiffLine {
  kind: "added" | "removed" | "same" | "gap";
  tokens: ThemedToken[];
}

/** The lines of a patch, without its file header. The old and the new side
 *  of each hunk are highlighted on their own, as each is a piece of code. */
export function highlightPatch(patch: string, file: string): DiffLine[] {
  const lines = patch.replace(/\n$/, "").split("\n");
  const hunks: string[][] = [];
  for (const line of lines) {
    if (line.startsWith("@@")) hunks.push([]);
    else hunks.at(-1)?.push(line);
  }
  return hunks.flatMap((hunk, i) => {
    // "\ No newline at end of file" is no line of either side.
    const shown = hunk.filter((l) => !l.startsWith("\\"));
    const side = (other: string) =>
      highlight(
        shown
          .filter((l) => l[0] !== other)
          .map((l) => l.slice(1))
          .join("\n"),
        file,
      );
    const before = side("+");
    const after = side("-");
    let b = 0;
    let a = 0;
    const out = shown.map((line): DiffLine => {
      if (line[0] === "-")
        return { kind: "removed", tokens: before[b++] ?? [] };
      if (line[0] === "+") return { kind: "added", tokens: after[a++] ?? [] };
      b++;
      return { kind: "same", tokens: after[a++] ?? [] };
    });
    return i === 0 ? out : [{ kind: "gap", tokens: [] } as DiffLine, ...out];
  });
}

/** What `read` answers with, taken apart: a line that names the file, its
 *  lines behind their numbers, and maybe a note that there are more. Null
 *  for a folder and whatever else has no such lines. */
export function numberedLines(
  output: string,
): { start: number; code: string; note: string } | null {
  const [header = "", ...body] = output.split("\n");
  const start = Number(header.match(/, lines (\d+)-\d+/)?.[1]);
  if (!body[0]?.startsWith(`${start}: `)) return null;
  let n = 0;
  while (body[n]?.startsWith(`${start + n}: `)) n++;
  return {
    start,
    code: body
      .slice(0, n)
      .map((l, i) => l.slice(`${start + i}: `.length))
      .join("\n"),
    note: body.slice(n).join("\n").trim(),
  };
}
