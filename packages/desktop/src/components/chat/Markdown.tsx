import dark from "@pierre/highlights/themes/github-dark";
import light from "@pierre/highlights/themes/github-light";
import { createHighlightsPlugin } from "@pierre/words/highlights";
import { createMermaidPlugin } from "@pierre/words/mermaid";
import { Markdown as Words } from "@pierre/words/react";
import { render } from "pele";
import type { MouseEvent } from "react";
import { openInBrowser } from "@/lib/servers";
import "@pierre/words/styles.css";
import "./markdown.css";

const escapeAttribute = (html: string) =>
  html.replaceAll("&", "&amp;").replaceAll('"', "&quot;");

const plugins = {
  code: createHighlightsPlugin({ themes: { light, dark } }),
  mermaid: createMermaidPlugin({ render }),
  renderers: [
    {
      language: "html",
      frame: true,
      // Once it is written, a preview: in a frame of its own origin, which
      // reaches neither the page nor the app's server.
      render: ({
        code,
        isIncomplete,
      }: {
        code: string;
        isIncomplete: boolean;
      }) =>
        isIncomplete
          ? null
          : `<iframe title="HTML preview" sandbox="allow-scripts" srcdoc="${escapeAttribute(code)}"></iframe>`,
    },
  ],
};
const controls = { code: { copy: true, download: false } };
const allowedHtml = { details: ["open"], summary: [] };

/** The agent's text. `onOpenLink` says whether it took a link; others, and
 *  any link ⌘-clicked, open in the user's browser (the window's open
 *  handler). */
export function Markdown({
  children,
  streaming = false,
  onOpenLink,
}: {
  children: string;
  streaming?: boolean;
  onOpenLink?: ((href: string) => boolean) | undefined;
}) {
  const onClick = (e: MouseEvent) => {
    const link = (e.target as Element).closest("a");
    if (link === null || e.defaultPrevented) return;
    e.preventDefault();
    if (!e.metaKey && !e.ctrlKey && onOpenLink?.(link.href)) return;
    void openInBrowser(link.href);
  };
  return (
    <Words
      cjk
      isAnimating={streaming}
      lineNumbers={false}
      controls={controls}
      allowedHtml={allowedHtml}
      plugins={plugins}
      onClick={onClick}
    >
      {children}
    </Words>
  );
}
