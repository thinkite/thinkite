import { useLingui } from "@lingui/react";
import { Text } from "react-native";
import { toolTitle } from "@/lib/tool-title";
import { isToolError, type ToolRenderBlock } from "@/lib/transcript-blocks";

/** The one line of a tool call, in the transcript and on top of its sheet. */
export function ToolTitle({
  block,
  className = "",
}: {
  block: ToolRenderBlock;
  className?: string;
}) {
  // The words come from a helper, so the compiler has to see the language.
  const { i18n } = useLingui();
  return <Line key={i18n.locale} block={block} className={className} />;
}

function Line({
  block,
  className,
}: {
  block: ToolRenderBlock;
  className: string;
}) {
  const { before, what, after } = toolTitle(block.detail, block.summary);
  const muted = isToolError(block)
    ? "text-red-600 dark:text-red-400"
    : "text-gray-500 dark:text-gray-400";
  return (
    <Text
      numberOfLines={1}
      className={`text-base text-gray-700 dark:text-gray-300 ${className}`}
    >
      <Text className={muted}>{before}</Text>
      {what}
      {after === "" ? null : <Text className={muted}>{after}</Text>}
    </Text>
  );
}
