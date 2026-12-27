import { CircleAlertIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Marker, MarkerContent, MarkerIcon } from "@/components/ui/marker";

/** What went wrong, in a line, with room for a button after it. */
export function ErrorLine({
  message,
  children,
}: {
  message: string;
  children?: ReactNode;
}) {
  return (
    <Marker role="alert" className="text-foreground">
      <MarkerIcon className="text-destructive">
        <CircleAlertIcon />
      </MarkerIcon>
      <MarkerContent>{message}</MarkerContent>
      {children}
    </Marker>
  );
}
