import { Pressable } from "react-native";
import type { ToolRenderBlock } from "@/lib/transcript-blocks";
import { useToolCallSheet } from "./tool-call-sheet";
import { ToolTitle } from "./tool-title";

/**
 * Trigger row for a paired tool_use+tool_result. Tap → opens the shared
 * ToolCallSheet (Paseo pattern). Inline preview was dropped along with the
 * per-row Accordion + per-row BottomSheet — all diff rendering moved into the
 * single shared sheet, so the virtualized list rows are uniform Pressables
 * that LegendList can recycle freely.
 *
 * Two specific bugs went away with the move:
 *   1. With LegendList virtualization, an inline-expanded accordion's open
 *      state was lost on scroll-out → fresh remount as collapsed. The sheet
 *      lives outside the virtualized list, so its open state is independent
 *      of row mount lifecycle.
 *   2. A per-row renderer remounting (the old inline-expand path) shifted
 *      neighboring rows during its measure pass. The sheet hosts ONE resident
 *      renderer (the Pierre webview) opened on demand — no per-row mounting,
 *      no virtualization pressure, no jitter.
 *
 * The row says what the call did (tool-title.ts).
 */
export function ToolBlock({ block }: { block: ToolRenderBlock }) {
  const { openToolCall } = useToolCallSheet();

  return (
    <Pressable onPress={() => openToolCall(block)} className="px-4 py-1.5">
      <ToolTitle block={block} />
    </Pressable>
  );
}
