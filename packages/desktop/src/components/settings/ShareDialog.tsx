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
  type Offer,
  shareProviders,
  signInOpen,
  useAccount,
} from "@/lib/account";
import { nameOf } from "@/lib/providers";
import { integrationsQuery } from "./ProviderDialog";
import { ProviderIcon } from "./ProviderIcon";

function Choice({ offers }: { offers: Offer[] }) {
  const { isBusy, error, run } = useRequest();
  const known = useQuery(integrationsQuery).data;
  const [chosen, setChosen] = useState(
    () => new Set(offers.filter((o) => o.isSuggested).map((o) => o.id)),
  );
  const choose = (id: string, isChosen: boolean) =>
    setChosen((old) => {
      const next = new Set(old);
      if (isChosen) next.add(id);
      else next.delete(id);
      return next;
    });
  const answer = (providers: string[]) =>
    void run(async () => void (await shareProviders(providers)));
  return (
    <>
      <DialogHeader>
        <DialogTitle>Add your providers to your account?</DialogTitle>
        <DialogDescription>
          All your devices can use them then. The others stay on this Mac.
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
        <Button variant="outline" disabled={isBusy} onClick={() => answer([])}>
          Don't add
        </Button>
        <Button
          disabled={isBusy || chosen.size === 0}
          onClick={() => answer([...chosen])}
        >
          {isBusy && <Spinner />}
          Add
        </Button>
      </DialogFooter>
    </>
  );
}

/** Once after signing in, if this Mac has providers that the account does
 *  not have. Until the user has answered, they go on working here. */
export function ShareDialog() {
  const offers = useAccount()?.sharing?.offers ?? [];
  const isSigningIn = useSelector(signInOpen);
  const isLettingIn = useSelector(letInOpen) !== null;
  // What it showed stays while it fades out.
  const [shown, setShown] = useState<Offer[]>([]);
  const key = (list: Offer[]) => list.map((one) => one.id).join();
  if (offers.length > 0 && key(offers) !== key(shown)) setShown(offers);
  return (
    <Dialog open={offers.length > 0 && !isSigningIn && !isLettingIn}>
      {/* Both answers are buttons. */}
      <DialogContent className="sm:max-w-sm" showCloseButton={false}>
        <Choice key={key(shown)} offers={shown} />
      </DialogContent>
    </Dialog>
  );
}
