import type { ReactElement } from "react";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";

/** An image in a dialog of its own. */
export function LargeImage({ src, name }: { src: string; name: string }) {
  return (
    <DialogContent className="sm:max-w-3xl">
      <DialogTitle className="truncate pr-8">{name}</DialogTitle>
      <img
        src={src}
        alt={name}
        className="max-h-[70svh] w-full rounded-lg object-contain"
      />
    </DialogContent>
  );
}

/** Opens an image large. */
export function ImagePreview({
  src,
  name,
  children,
}: {
  src: string;
  name: string;
  /** The button that opens it. */
  children: ReactElement;
}) {
  return (
    <Dialog>
      <DialogTrigger render={children} />
      <LargeImage src={src} name={name} />
    </Dialog>
  );
}
