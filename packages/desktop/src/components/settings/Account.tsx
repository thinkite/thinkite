import type { Device } from "@thinkite/protocol";
import { SmartphoneIcon } from "lucide-react";
import { useState } from "react";
import { ErrorLine } from "@/components/ErrorLine";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import {
  type AccountStatus,
  setRemoteControl,
  signInOpen,
  signOut,
  signOutDevice,
  useAccount,
  useDevices,
} from "@/lib/account";
import { ConfirmButton, messageOf, Note, Row, Section } from "./parts";

function SignIn({ notice }: { notice: AccountStatus["notice"] }) {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <SmartphoneIcon />
        </EmptyMedia>
        <EmptyTitle>Use this Mac from your phone</EmptyTitle>
        <EmptyDescription>
          {notice === "signed_out_elsewhere"
            ? "This Mac was signed out from another device, or the sign-in expired. Sign in again to use it from your phone."
            : "Sign in here and in Thinkite on your phone to start tasks and follow them anywhere. Everything else works without an account."}
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button onClick={() => signInOpen.set(true)}>Sign in</Button>
      </EmptyContent>
    </Empty>
  );
}

/** What the switch does, or what keeps it from doing so. */
function remoteControlNote({ remoteControl, notice }: AccountStatus): string {
  if (!remoteControl.available)
    return "Not available right now. Try restarting Thinkite";
  if (notice === "removed_elsewhere")
    return "Turned off from another device. Turn it on here to use it again";
  if (remoteControl.enabled && !remoteControl.listening)
    return "Devices can't connect right now. Turn it off and on again";
  return "Work on this Mac from your phone, also with the window closed";
}

function RemoteControl({ account }: { account: AccountStatus }) {
  const { available, enabled } = account.remoteControl;
  // Shows the position asked for while the service answers.
  const [asked, setAsked] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const change = (next: boolean) => {
    setAsked(next);
    setError(null);
    setRemoteControl(next)
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => setAsked(null));
  };
  return (
    <Row
      title="Remote control"
      description={remoteControlNote(account)}
      footer={error !== null && <ErrorLine message={error} />}
    >
      <Switch
        aria-label="Remote control"
        checked={asked ?? enabled}
        disabled={!available || asked !== null}
        onCheckedChange={change}
      />
    </Row>
  );
}

const dayOf = (device: Device) =>
  new Date(device.createdAt).toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
  });

function DeviceRow({ device }: { device: Device }) {
  const [error, setError] = useState<string | null>(null);
  const name = device.name ?? "Unknown device";
  const signedIn = `Signed in ${dayOf(device)}`;
  return (
    <Row
      title={name}
      description={
        device.platform ? `${device.platform} · ${signedIn}` : signedIn
      }
      footer={error !== null && <ErrorLine message={error} />}
    >
      {device.current ? (
        <Badge variant="secondary">This Mac</Badge>
      ) : (
        <ConfirmButton
          variant="outline"
          aria-label={`Revoke ${name}, signed in ${dayOf(device)}`}
          confirm={{
            title: `Revoke ${name}?`,
            // What it holds is good for ten minutes, and checked without
            // the service.
            description: `The one signed in ${dayOf(device)} is signed out of your account and needs a new code to sign in again. If it is connected to one of your computers now, that can last up to 10 more minutes.`,
            action: "Revoke",
            onConfirm: () => {
              setError(null);
              signOutDevice(device.id).catch((err: unknown) =>
                setError(messageOf(err)),
              );
            },
          }}
        >
          Revoke
        </ConfirmButton>
      )}
    </Row>
  );
}

function SignedIn({
  account,
  email,
}: {
  account: AccountStatus;
  email: string;
}) {
  const { data, error } = useDevices(true);
  const [isLeaving, setLeaving] = useState(false);
  return (
    <>
      <Section>
        <Row title={email} description="Signed in on this Mac">
          <Button
            size="sm"
            variant="outline"
            disabled={isLeaving}
            onClick={() => {
              setLeaving(true);
              void signOut().finally(() => setLeaving(false));
            }}
          >
            {isLeaving && <Spinner />}
            Sign out
          </Button>
        </Row>
        <RemoteControl account={account} />
      </Section>
      <Section title="Devices">
        {data ? (
          data.devices.map((device) => (
            <DeviceRow key={device.id} device={device} />
          ))
        ) : (
          <Note>{error ? error.message : "Loading…"}</Note>
        )}
      </Section>
    </>
  );
}

export function Account() {
  // The switch can go off from another device while the page is open.
  const account = useAccount(5_000);
  if (account === null) return <Spinner />;
  return account.user === null ? (
    <SignIn notice={account.notice} />
  ) : (
    <SignedIn account={account} email={account.user.email} />
  );
}
