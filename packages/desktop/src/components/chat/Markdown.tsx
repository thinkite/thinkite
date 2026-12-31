import dark from "@pierre/highlights/themes/github-dark";
import light from "@pierre/highlights/themes/github-light";
import { createHighlightsPlugin } from "@pierre/words/highlights";
import { createMermaidPlugin } from "@pierre/words/mermaid";
import { Markdown as Words } from "@pierre/words/react";
import { render } from "pele";
import { type MouseEvent, useEffect, useRef, useState } from "react";
import { Dialog } from "@/components/ui/dialog";
import { client } from "@/lib/client";
import { openInBrowser } from "@/lib/servers";
import { LargeImage } from "./ImagePreview";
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
const components = {
  // A file of the computer, not of this page: `useFiles` reads it.
  img: (html: string) =>
    html.replace(/ src="(?![a-z][a-z\d+.-]*:)/i, ' data-file="'),
};

async function dataUrl(file: string, directory: string): Promise<string> {
  const blob = await (await client.readFile(file, directory)).blob();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/** Shows the images whose files lie in the folder, or have an absolute path.
 *  Until one is read, and if it can't be, its description stands there. */
function useFiles(directory: string | undefined) {
  const root = useRef<HTMLDivElement>(null);
  const [read] = useState(() => new Map<string, Promise<string>>());
  // After every render: the text may have grown.
  useEffect(() => {
    if (directory === undefined) return;
    const images = root.current?.querySelectorAll<HTMLImageElement>(
      "img[data-file]:not([src])",
    );
    for (const image of images ?? []) {
      const file = image.dataset.file ?? "";
      const url = read.get(file) ?? dataUrl(file, directory);
      read.set(file, url);
      url.then(
        (src) => (image.src = src),
        () => {},
      );
    }
  });
  return root;
}

/** The agent's text. `onOpenLink` says whether it took a link; others, and
 *  any link ⌘-clicked, open in the user's browser (the window's open
 *  handler). `directory` is where the paths of its images start. */
export function Markdown({
  children,
  streaming = false,
  directory,
  onOpenLink,
}: {
  children: string;
  streaming?: boolean;
  directory?: string | undefined;
  onOpenLink?: ((href: string) => boolean) | undefined;
}) {
  const root = useFiles(directory);
  const [large, setLarge] = useState<{ src: string; name: string }>();
  const onClick = (e: MouseEvent) => {
    const link = (e.target as Element).closest("a");
    if (link === null && e.target instanceof HTMLImageElement && e.target.src)
      setLarge({ src: e.target.src, name: e.target.alt });
    if (link === null || e.defaultPrevented) return;
    e.preventDefault();
    if (!e.metaKey && !e.ctrlKey && onOpenLink?.(link.href)) return;
    void openInBrowser(link.href);
  };
  return (
    <div ref={root} className="contents">
      <Words
        cjk
        isAnimating={streaming}
        lineNumbers={false}
        controls={controls}
        allowedHtml={allowedHtml}
        components={components}
        plugins={plugins}
        onClick={onClick}
      >
        {children}
      </Words>
      {large !== undefined && (
        <Dialog open onOpenChange={() => setLarge(undefined)}>
          <LargeImage {...large} />
        </Dialog>
      )}
    </div>
  );
}
