import { type ReactNode, useMemo } from "react";
import {
  CodeBlock,
  CodeBlockContent,
  CodeBlockFooter,
  CodeBlockLine,
} from "@/components/ui/code-block";
import {
  highlight,
  highlightPatch,
  numberedLines,
  type ThemedToken,
} from "@/lib/highlight";

// What a tool call opens to: text as it is, or code in its colors.

/** Text that is no code, such as what a command printed. */
export function Output({ children }: { children: string }) {
  return (
    <CodeBlock size="sm">
      <CodeBlockContent wrap className="max-h-64">
        {children}
      </CodeBlockContent>
    </CodeBlock>
  );
}

const colored = (tokens: ThemedToken[]): ReactNode[] =>
  tokens.map((t) => (
    <span key={t.offset} style={t.htmlStyle}>
      {t.content}
    </span>
  ));

export function Script({ code }: { code: string }) {
  const lines = useMemo(() => highlight(code, "typescript"), [code]);
  return (
    <CodeBlock size="sm">
      <CodeBlockContent wrap className="max-h-64">
        {lines.map((tokens, i) => (
          <CodeBlockLine key={i}>{colored(tokens)}</CodeBlockLine>
        ))}
      </CodeBlockContent>
    </CodeBlock>
  );
}

/** What `read` found in a file. */
export function FileText({ output, file }: { output: string; file: string }) {
  const text = useMemo(() => {
    const found = numberedLines(output);
    return found && { ...found, lines: highlight(found.code, file) };
  }, [output, file]);
  if (text === null) return <Output>{output}</Output>;
  return (
    <CodeBlock size="sm">
      <CodeBlockContent
        wrap
        lineNumbers
        startLine={text.start}
        className="max-h-64"
      >
        {text.lines.map((tokens, i) => (
          <CodeBlockLine key={i}>{colored(tokens)}</CodeBlockLine>
        ))}
      </CodeBlockContent>
      {text.note !== "" && <CodeBlockFooter>{text.note}</CodeBlockFooter>}
    </CodeBlock>
  );
}

/** A patch without its file header, which the line above names. */
export function Diff({ patch, file }: { patch: string; file: string }) {
  const lines = useMemo(() => highlightPatch(patch, file), [patch, file]);
  return (
    <CodeBlock size="sm">
      <CodeBlockContent className="max-h-96">
        {lines.map(({ kind, tokens }, i) => (
          <CodeBlockLine
            key={i}
            variant={kind === "added" || kind === "removed" ? kind : "default"}
          >
            {kind === "gap" ? "⋯" : colored(tokens)}
          </CodeBlockLine>
        ))}
      </CodeBlockContent>
    </CodeBlock>
  );
}
