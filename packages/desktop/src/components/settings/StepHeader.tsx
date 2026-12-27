import { DialogHeader } from "@astryxdesign/core/Dialog";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { ArrowLeftIcon } from "lucide-react";
import { ProviderIcon } from "./ProviderIcon";

/** The provider's mark and name, after a way back to the list if that is
 *  where the user came from. */
export function StepHeader({
  id,
  name,
  onBack,
  onDone,
}: {
  id: string;
  name: string;
  onBack: (() => void) | undefined;
  onDone: () => void;
}) {
  return (
    <DialogHeader
      startContent={
        onBack !== undefined ? (
          <IconButton
            label="Back"
            variant="ghost"
            size="sm"
            icon={<Icon icon={ArrowLeftIcon} size="sm" />}
            onClick={onBack}
            // Centered on the title's line, its arrow on the fields' edge.
            className="-my-1 -ml-1.5"
          />
        ) : undefined
      }
      title={
        <span className="flex items-center gap-2">
          <ProviderIcon id={id} />
          {name}
        </span>
      }
      onOpenChange={onDone}
    />
  );
}
