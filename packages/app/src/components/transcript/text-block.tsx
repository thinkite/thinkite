import { Text, View } from "react-native";
import { ImageStack } from "@/components/image-stack";
import { ChatMarkdown } from "@/lib/markdown";
import { imageUri, type TextRenderBlock } from "@/lib/transcript-blocks";

/**
 * Chat-mode rendering: user messages get a right-aligned blue bubble
 * (~85% max width — the parent transcript container already provides
 * outer horizontal padding, so the bubble can use most of the inner
 * column). Assistant messages stream as full-width markdown via
 * `ChatMarkdown` (enriched: Fabric, Yoga-self-sizing, so rows hit
 * LegendList with real height on first layout; native code highlighting).
 * See its header for the design.
 *
 * `streaming` comes from ChatPanel's derivation (last block && assistant
 * && turn running — there is no protocol-level settle signal; computer
 * ignores content_block_stop). It gates two things downstream: remend
 * repair of unterminated inline syntax, and — performance-critical —
 * enriched's streamingAnimation, which must be FALSE for settled messages
 * (measurement cache) and TRUE only for actively-changing content (see
 * ChatMarkdownProps.streaming).
 *
 * Bubble shape mirrors Claude Desktop's user-message look — pale blue
 * background, dark navy text. Role labels (YOU / CLAUDE) are
 * deliberately dropped — alignment + bubble styling carry the speaker
 * signal, matching mainstream chat-app convention.
 *
 * Image attachments (user messages only) render as a right-aligned
 * `<ImageStack>` ABOVE the text bubble — iMessage-style "image
 * floats above the caption". Image-only messages (no caption) skip
 * the blue bubble entirely; text-only messages skip the stack. Both
 * paths share the outer `items-end` so alignment stays consistent.
 */
export function TextBlock({
  block,
  directory,
  streaming = false,
}: {
  block: TextRenderBlock;
  directory: string | undefined;
  streaming?: boolean;
}) {
  if (block.role === "user") {
    const uris =
      block.images && block.images.length > 0
        ? block.images.map(imageUri)
        : undefined;
    const hasText = block.text.length > 0;
    return (
      <View className="px-4 py-2.5 items-end gap-2">
        {uris && <ImageStack urls={uris} />}
        {hasText && (
          <View className="max-w-[85%] rounded-xl bg-[#0A0A0A0F] dark:bg-[#FAFAFA14] px-3 py-2">
            <Text
              selectable
              className="text-base text-[#0A0A0A] dark:text-[#FAFAFA]"
            >
              {block.text}
            </Text>
          </View>
        )}
      </View>
    );
  }
  return (
    <View className="px-4 py-1.5">
      <ChatMarkdown
        markdown={block.text}
        directory={directory}
        streaming={streaming}
      />
    </View>
  );
}
