import { useId } from "react";
import { cn } from "@/lib/utils";

/** The four folds, lit as in the colored icon: brightest on top. */
const folds = [
  { points: "32,172 84,0 138.94,62.52", color: "oklch(0.92 0 0)" },
  { points: "84,0 200,0 138.94,62.52", color: "oklch(1 0 0)" },
  { points: "200,0 200,132 138.94,62.52", color: "oklch(0.84 0 0)" },
  { points: "32,172 138.94,62.52 200,132", color: "oklch(0.74 0 0)" },
];

/**
 * The icon in gray, the same in light and dark: thinkite-brand/icon-master.svg
 * on its 200 grid. The hairline on top has the color of a field border; the
 * kite reaches the corner and would run into a white page without it.
 */
export function ThinkiteMark({ className }: { className?: string }) {
  const clip = useId();
  return (
    <svg
      viewBox="0 0 200 200"
      className={cn(
        "rounded-[22.5%] shadow-[0_1px_2px_rgb(0_0_0/0.08),0_4px_12px_rgb(0_0_0/0.14)]",
        className,
      )}
      aria-hidden
    >
      <clipPath id={clip}>
        {/* A little inside the border, or the corners show dark. */}
        <rect x="1.5" y="1.5" width="197" height="197" rx="43.5" />
      </clipPath>
      <rect
        x="1.5"
        y="1.5"
        width="197"
        height="197"
        rx="43.5"
        className="fill-neutral-700"
      />
      <g clipPath={`url(#${clip})`} strokeWidth="0.6">
        {folds.map(({ points, color }) => (
          // The stroke covers the seams between the folds.
          <polygon key={points} points={points} fill={color} stroke={color} />
        ))}
      </g>
      <rect
        x="2"
        y="2"
        width="196"
        height="196"
        rx="43"
        fill="none"
        strokeWidth="4"
        className="stroke-border"
      />
    </svg>
  );
}
