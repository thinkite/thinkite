import dark from "@pierre/highlights/themes/github-dark";
import light from "@pierre/highlights/themes/github-light";
import { createHighlightsPlugin } from "@pierre/words/highlights";
import { createMermaidPlugin } from "@pierre/words/mermaid";
import { Markdown as Words } from "@pierre/words/react";
import { render } from "pele";
import { type MouseEvent, useLayoutEffect, useRef, useState } from "react";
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
  // A file of the computer, not of this page: only its description, until
  // `useFiles` has read it.
  img: (html: string) =>
    html.replace(
      /^<img.*? src="(?![a-z][a-z\d+.-]*:)([^"]*)" alt="([^"]*)".*/is,
      '<span data-file="$1">$2</span>',
    ),
};

async function readImage(file: string, directory: string) {
  const blob = await (await client.readFile(file, directory)).blob();
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image();
    image.dataset.markdown = "img";
    image.onload = () => resolve(image);
    image.onerror = reject;
    const reader = new FileReader();
    reader.onload = () => (image.src = reader.result as string);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

/** Shows the images whose files lie in the folder, or have an absolute path.
 *  If one can't be read, its description stays. */
function useFiles(directory: string | undefined) {
  const root = useRef<HTMLDivElement>(null);
  const [images] = useState(() => new Map<string, Promise<HTMLImageElement>>());
  // After every render, before it is painted: a paragraph that grows has its
  // description back.
  useLayoutEffect(() => {
    if (directory === undefined) return;
    const places = root.current?.querySelectorAll<HTMLElement>(
      "[data-file]:not(:has(img))",
    );
    for (const place of places ?? []) {
      const file = place.dataset.file ?? "";
      const read = images.get(file) ?? readImage(file, directory);
      images.set(file, read);
      read.then(
        (image) => {
          const shown = image.isConnected
            ? (image.cloneNode() as HTMLImageElement)
            : image;
          shown.alt = place.textContent;
          place.replaceChildren(shown);
        },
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
