import { useLingui } from "@lingui/react/macro";
import { FileTextIcon } from "lucide-react";
import type { ReactNode } from "react";
import {
  Attachment,
  AttachmentContent,
  AttachmentMedia,
  AttachmentTitle,
  AttachmentTrigger,
} from "@/components/ui/attachment";
import { ImagePreview } from "./ImagePreview";

/** An attached file, the same in the composer and in a sent message. An
 *  image opens large. */
export function FileCard({
  name,
  image,
  children,
}: {
  name: string;
  /** The picture, if it is one. */
  image?: string | undefined;
  /** A button at the end. */
  children?: ReactNode;
}) {
  const { t } = useLingui();
  return (
    <Attachment size="sm">
      <AttachmentMedia variant={image ? "image" : "icon"}>
        {image ? <img src={image} alt="" /> : <FileTextIcon />}
      </AttachmentMedia>
      <AttachmentContent>
        <AttachmentTitle>{name}</AttachmentTitle>
      </AttachmentContent>
      {children}
      {image && (
        <ImagePreview src={image} name={name}>
          <AttachmentTrigger aria-label={t`Open ${name}`} />
        </ImagePreview>
      )}
    </Attachment>
  );
}
