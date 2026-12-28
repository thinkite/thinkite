import { useQuery } from "@tanstack/react-query";
import { useSelector } from "@tanstack/react-store";
import { useState } from "react";
import { useRequest } from "@/components/SignInForms";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldTitle,
} from "@/components/ui/field";
import { Spinner } from "@/components/ui/spinner";
import {
  letInOpen,
  moveProviders,
  moving,
  type Offer,
  signInOpen,
} from "@/lib/account";
import { nameOf } from "@/lib/providers";
import { integrationsQuery } from "./ProviderDialog";
import { ProviderIcon } from "./ProviderIcon";

function Choice({ offers }: { offers: Offer[] }) {
  const { isBusy, error, run } = useRequest();
  const known = useQuery(integrationsQuery).data;
  const [chosen, setChosen] = useState(
    () => new Set(offers.filter((o) => !o.isUpdate).map((o) => o.id)),
  );
  const choose = (id: string, isChosen: boolean) =>
    setChosen((old) => {
      const next = new Set(old);
      if (isChosen) next.add(id);
      else next.delete(id);
      return next;
    });
  const move = () =>
    void run(async () => {
      await moveProviders([...chosen]);
      close();
    });
  return (
    <>
      <DialogHeader>
        <DialogTitle>Move these providers to your account?</DialogTitle>
        <DialogDescription>
          All your devices can use them. They leave this Mac when you sign out.
        </DialogDescription>
      </DialogHeader>
      <FieldGroup className="gap-2">
        {offers.map(({ id, name, url, isUpdate }) => {
          const integration = known?.find((one) => one.id === id);
          return (
            <FieldLabel key={id}>
              <Field orientation="horizontal">
                <Checkbox
                  checked={chosen.has(id)}
                  disabled={isBusy}
                  onCheckedChange={(next) => choose(id, next)}
                />
                <span className="mt-0.5 flex">
                  <ProviderIcon id={id} />
                </span>
                <FieldContent>
                  <FieldTitle>
                    {integration ? nameOf(integration) : name}
                  </FieldTitle>
                  {(url !== null || isUpdate) && (
                    <FieldDescription>
                      {[url, isUpdate && "Replaces the one in your account"]
                        .filter(Boolean)
                        .join(" · ")}
                    </FieldDescription>
                  )}
                </FieldContent>
              </Field>
            </FieldLabel>
          );
        })}
      </FieldGroup>
      <FieldError>{error}</FieldError>
      <DialogFooter>
        <Button variant="outline" disabled={isBusy} onClick={close}>
          Not now
        </Button>
        <Button disabled={isBusy || chosen.size === 0} onClick={move}>
          {isBusy && <Spinner />}
          Move
        </Button>
      </DialogFooter>
    </>
  );
}

const close = () => moving.set((now) => ({ ...now, isOpen: false }));

/** After signing in, if there are providers that are only on this Mac. Those
 *  that do not move stay as they are. */
export function MoveDialog() {
  const { isOpen, offers } = useSelector(moving);
  const isSigningIn = useSelector(signInOpen);
  const isLettingIn = useSelector(letInOpen) !== null;
  return (
    <Dialog
      open={isOpen && !isSigningIn && !isLettingIn}
      onOpenChange={(next) => !next && close()}
    >
      <DialogContent className="sm:max-w-sm">
        <Choice offers={offers} />
      </DialogContent>
    </Dialog>
  );
}
