import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

/** A grey sheet behind the composer, sticking out above it. */
export function ComposerTray({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "mx-3 -mb-5 flex rounded-t-2xl bg-muted px-1 pt-1 pb-6 dark:bg-muted/40",
        className,
      )}
      {...props}
    />
  );
}
