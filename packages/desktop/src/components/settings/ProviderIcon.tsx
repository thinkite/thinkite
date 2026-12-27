import { Icon } from "@astryxdesign/core/Icon";
import { BrainIcon } from "lucide-react";

// A provider's own mark in the color of the text beside it. The files draw in
// one color, so they serve as masks and follow the light and dark mode.

const FILES = import.meta.glob<string>("../../assets/providers/*.svg", {
  eager: true,
  query: "?url",
  import: "default",
});

/** Those that share the mark of another. */
const SAME: Readonly<Record<string, string>> = {
  "moonshotai-cn": "moonshotai",
  zhipuai: "zai",
};

/** A brain for a provider without a mark, such as an address of one's own. */
export function ProviderIcon({ id }: { id: string }) {
  const file = FILES[`../../assets/providers/${SAME[id] ?? id}.svg`];
  if (file === undefined) return <Icon icon={BrainIcon} size="md" />;
  return (
    <span
      aria-hidden
      className="inline-block size-5 shrink-0 bg-current"
      style={{ mask: `url("${file}") center / contain no-repeat` }}
    />
  );
}
