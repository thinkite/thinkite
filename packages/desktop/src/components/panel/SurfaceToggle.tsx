import {
  FileDiffIcon,
  GlobeIcon,
  LayoutListIcon,
  TerminalIcon,
} from "lucide-react";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { isHere } from "@/lib/computers";

const SURFACES = [
  { value: "info", label: "Session info", icon: LayoutListIcon },
  { value: "terminal", label: "Terminal", icon: TerminalIcon },
  { value: "browser", label: "Browser", icon: GlobeIcon },
  { value: "diff", label: "Changes", icon: FileDiffIcon },
] as const;
const shown = SURFACES.filter(({ value }) => isHere || value !== "browser");

/** What the panel beside a chat shows. */
export type Surface = (typeof SURFACES)[number]["value"];

/** Opens the panel on one of its views; a click on the open one closes it. */
export function SurfaceToggle({
  value,
  onChange,
}: {
  value: Surface | null;
  onChange: (surface: Surface | null) => void;
}) {
  return (
    <ToggleGroup
      aria-label="Panel"
      size="sm"
      spacing={1}
      value={value ? [value] : []}
      onValueChange={([next]) => onChange((next as Surface) ?? null)}
    >
      {shown.map(({ value, label, icon: Icon }) => (
        <Tooltip key={value}>
          <TooltipTrigger
            render={
              <ToggleGroupItem
                value={value}
                aria-label={label}
                className="px-2 text-muted-foreground aria-pressed:text-foreground"
              />
            }
          >
            <Icon />
          </TooltipTrigger>
          <TooltipContent side="bottom">{label}</TooltipContent>
        </Tooltip>
      ))}
    </ToggleGroup>
  );
}
