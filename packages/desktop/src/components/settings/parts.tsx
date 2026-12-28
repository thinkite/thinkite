import { ArrowUpRightIcon, ChevronRightIcon } from "lucide-react";
import { type ComponentProps, type ReactNode, useState } from "react";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { Button } from "@/components/ui/button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemFooter,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { cn } from "@/lib/utils";

/** What some settings have in common, where a page has several of these. */
export function Group({
  title,
  children,
}: {
  title?: string | undefined;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2">
      {title && <h3 className="px-3.5 text-muted-foreground">{title}</h3>}
      {children}
    </section>
  );
}

/** Rows in a frame. */
export function Section({ title, children }: ComponentProps<typeof Group>) {
  return (
    <Group title={title}>
      <ItemGroup className="gap-0! overflow-hidden rounded-2xl border">
        {children}
      </ItemGroup>
    </Group>
  );
}

export function Row({
  title,
  description,
  icon,
  children,
  footer,
  onClick,
  href,
  isOff = false,
}: {
  title: ReactNode;
  description?: ReactNode;
  icon?: ReactNode;
  /** The control at the end. */
  children?: ReactNode;
  /** A line of its own below. */
  footer?: ReactNode;
  /** The whole row leads on. */
  onClick?: () => void;
  /** The whole row is a link, which opens in the browser. */
  href?: string;
  /** Nothing can be done with it now. */
  isOff?: boolean;
}) {
  return (
    <div role="listitem" className="not-last:border-b">
      <Item
        size="sm"
        render={
          href ? (
            <a href={href} target="_blank" rel="noreferrer" />
          ) : onClick ? (
            <button type="button" disabled={isOff} onClick={onClick} />
          ) : undefined
        }
        // The rows touch: square, with the focus ring inside.
        className={cn(
          "rounded-none focus-visible:ring-inset",
          onClick && "text-left not-disabled:hover:bg-muted",
          isOff && "opacity-50",
        )}
      >
        {icon && <ItemMedia variant="icon">{icon}</ItemMedia>}
        <ItemContent>
          <ItemTitle>{title}</ItemTitle>
          {description && (
            // An error can be long, and all of it counts.
            <ItemDescription className="line-clamp-none wrap-break-word">
              {description}
            </ItemDescription>
          )}
        </ItemContent>
        {(children || onClick || href) && (
          <ItemActions>
            {children}
            {onClick && <ChevronRightIcon className="size-4" />}
            {href && <ArrowUpRightIcon className="size-4" />}
          </ItemActions>
        )}
        {footer && <ItemFooter>{footer}</ItemFooter>}
      </Item>
    </div>
  );
}

/** A row with nothing but a remark. */
export const Note = ({ children }: { children: ReactNode }) => (
  <Row title={<span className="text-muted-foreground">{children}</span>} />
);

/** A button that asks first. */
export function ConfirmButton({
  confirm,
  ...props
}: ComponentProps<typeof Button> & {
  confirm: Omit<ComponentProps<typeof ConfirmDialog>, "open" | "onOpenChange">;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)} {...props} />
      <ConfirmDialog open={open} onOpenChange={setOpen} {...confirm} />
    </>
  );
}

export const messageOf = (err: unknown) =>
  err instanceof Error ? err.message : String(err);
