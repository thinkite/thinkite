import { useSelector } from "@tanstack/react-store";
import { useEffect, useState } from "react";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { SixDigits, useRequest } from "@/components/SignInForms";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldError, FieldGroup } from "@/components/ui/field";
import { Spinner } from "@/components/ui/spinner";
import {
  type Asking,
  checkAccount,
  letIn,
  letInOpen,
  removeDevice,
  useAccount,
} from "@/lib/account";

/** Going back and forth between windows asks the service only so often. */
const CHECK_PAUSE_MS = 10_000;
/** The dialog is not open for longer than a device asks. */
const CHECK_MS = 5_000;

/** Looks for devices that want to be let in when the user comes to the
 *  window, and asks about each of them once. */
function useAsking() {
  const account = useAccount();
  const isSignedIn = Boolean(account?.user);
  useEffect(() => {
    if (!isSignedIn) return;
    void fetch("/api/notifications", { method: "POST" }).catch(() => {});
    let last = 0;
    const check = () => {
      if (Date.now() - last < CHECK_PAUSE_MS) return;
      last = Date.now();
      checkAccount().catch(() => {});
    };
    check();
    window.addEventListener("focus", check);
    return () => window.removeEventListener("focus", check);
  }, [isSignedIn]);

  const sharing = account?.sharing;
  const open = useSelector(letInOpen);
  const [seen] = useState(() => new Set<string>());
  useEffect(() => {
    if (sharing?.state !== "in") return;
    for (const one of sharing.waiting) {
      if (seen.has(one.request)) continue;
      if (open === null) {
        seen.add(one.request);
        letInOpen.set(one);
        return;
      }
      // After a wrong code it asks again.
      if (one.publicKey === open.publicKey) seen.add(one.request);
    }
  }, [sharing, open, seen]);
}

function LetIn({ device }: { device: Pick<Asking, "publicKey" | "name"> }) {
  const { publicKey, name } = device;
  const { isBusy, error, run, clear } = useRequest();
  const [code, setCode] = useState("");
  const [isRefusing, setRefusing] = useState(false);
  const close = () => letInOpen.set(null);
  const waiting = useAccount()?.sharing?.waiting ?? [];
  const isAsking = waiting.some((one) => one.publicKey === publicKey);
  useEffect(() => {
    const timer = setInterval(
      () => void checkAccount().catch(() => {}),
      CHECK_MS,
    );
    return () => clearInterval(timer);
  }, []);
  // Another device was faster, or it gave up. It does not ask while its
  // answer to our code is on the way.
  const isOver = !isAsking && !isBusy && error === null;
  useEffect(() => {
    if (isOver) letInOpen.set(null);
  }, [isOver]);
  return (
    <>
      <DialogHeader>
        <DialogTitle>Add a new device?</DialogTitle>
        <DialogDescription>
          Enter the code shown on{" "}
          <span className="font-medium break-words text-foreground">
            {name}
          </span>
          . It can then use your API keys and control your computers.
        </DialogDescription>
      </DialogHeader>
      <FieldGroup>
        <Field data-invalid={error !== null}>
          <SixDigits
            isBusy={isBusy}
            isInvalid={error !== null}
            value={code}
            onChange={(next) => {
              setCode(next);
              clear();
            }}
            onComplete={(typed) =>
              void run(async () => {
                try {
                  await letIn(publicKey, typed);
                  close();
                } catch (err) {
                  setCode("");
                  throw err;
                }
              })
            }
          />
          <FieldError>{error}</FieldError>
        </Field>
        <Field>
          <Button
            variant="outline"
            disabled={isBusy}
            onClick={() => setRefusing(true)}
          >
            {isBusy && <Spinner />}
            {isBusy ? "Checking…" : "This isn't my device"}
          </Button>
        </Field>
      </FieldGroup>
      <ConfirmDialog
        open={isRefusing}
        onOpenChange={setRefusing}
        title="Sign out this device?"
        description={`${name} won't get your API keys. If you don't know it, somebody may have access to your email, so change that password.`}
        action="Sign out"
        onConfirm={() =>
          void run(async () => {
            await removeDevice({ id: publicKey, publicKey });
            close();
          })
        }
      />
    </>
  );
}

/** Opens by itself when a device wants to be let in. */
export function LetInDialog() {
  useAsking();
  const device = useSelector(letInOpen);
  return (
    <Dialog
      open={device !== null}
      onOpenChange={(next) => {
        if (!next) letInOpen.set(null);
      }}
      // A stray click must not lose it.
      disablePointerDismissal
    >
      <DialogContent className="sm:max-w-sm">
        {device && <LetIn key={device.publicKey} device={device} />}
      </DialogContent>
    </Dialog>
  );
}
