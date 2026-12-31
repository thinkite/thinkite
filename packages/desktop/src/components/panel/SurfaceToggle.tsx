import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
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
  { value: "info", label: msg`Session info`, icon: LayoutListIcon },
  { value: "terminal", label: msg`Terminal`, icon: TerminalIcon },
  { value: "browser", label: msg`Browser`, icon: GlobeIcon },
  { value: "diff", label: msg`Changes`, icon: FileDiffIcon },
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
  const { t } = useLingui();
  return (
    <ToggleGroup
      aria-label={t`Panel`}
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
                aria-label={t(label)}
                className="px-2 text-muted-foreground aria-pressed:text-foreground"
              />
            }
          >
            <Icon />
          </TooltipTrigger>
          <TooltipContent side="bottom">{t(label)}</TooltipContent>
        </Tooltip>
      ))}
    </ToggleGroup>
  );
}
