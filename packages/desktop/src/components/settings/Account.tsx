import { SmartphoneIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { ErrorLine } from "@/components/ErrorLine";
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
  type AccountDevice,
  type AccountStatus,
  checkAccount,
  letInOpen,
  removeDevice,
  setRemoteControl,
  signInOpen,
  signOut,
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
            : "Sign in here and in Thinkite on your phone to start tasks and follow them anywhere. Your devices then also use the same API keys. Everything else works without an account."}
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button onClick={() => signInOpen.set("email")}>Sign in</Button>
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

/** Rare, but this Mac no longer hears of new keys then. */
function LeftBehind() {
  return (
    <Row
      title="API keys"
      description="Another device started over. This Mac keeps the keys it has until you enter its code there"
    >
      <Button size="sm" onClick={() => signInOpen.set("join")}>
        Show code
      </Button>
    </Row>
  );
}

const dayOf = (date: string) =>
  new Date(date).toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
  });

function DeviceRow({
  device,
  isAsking,
}: {
  device: AccountDevice;
  isAsking: boolean;
}) {
  const [error, setError] = useState<string | null>(null);
  const name = device.name ?? "Unknown device";
  const added = device.createdAt
    ? `${device.sessionId ? "Signed in" : "Added"} ${dayOf(device.createdAt)}`
    : // It keeps its place for when it comes back.
      "Signed out";
  const details = isAsking
    ? "Wants to join your account"
    : [
        device.current ? "This Mac" : device.platform,
        added,
        device.isIn === false && "Doesn't have your API keys",
      ]
        .filter(Boolean)
        .join(" · ");
  const { publicKey } = device;
  return (
    <Row
      title={name}
      description={details}
      footer={error !== null && <ErrorLine message={error} />}
    >
      {isAsking && publicKey && (
        <Button size="sm" onClick={() => letInOpen.set({ publicKey, name })}>
          Enter code
        </Button>
      )}
      {/* This Mac signs out above. */}
      {!device.current && !isAsking && (
        <ConfirmButton
          variant="outline"
          aria-label={`Remove ${name}`}
          confirm={{
            title: "Remove this device?",
            description: device.isIn
              ? `${name} is signed out and gets no more API keys. It may have kept those it had, so if somebody else has it now, replace them at your providers.`
              : `${name} is signed out of your account and needs a new code to sign in again.`,
            action: "Remove",
            onConfirm: () => {
              setError(null);
              removeDevice(device).catch((err: unknown) =>
                setError(messageOf(err)),
              );
            },
          }}
        >
          Remove
        </ConfirmButton>
      )}
    </Row>
  );
}

/** How often to look for devices while the user has the list in front. */
const CHECK_MS = 5_000;

function SignedIn({
  account,
  email,
}: {
  account: AccountStatus;
  email: string;
}) {
  const { data, error, refetch } = useDevices(true);
  const waiting = account.sharing?.waiting ?? [];
  const isAsking = (device: AccountDevice) =>
    waiting.some((one) => one.publicKey === device.publicKey);
  useEffect(() => {
    const timer = setInterval(
      () => void checkAccount().catch(() => {}),
      CHECK_MS,
    );
    return () => clearInterval(timer);
  }, []);
  // Who is on the list has changed.
  const asking = waiting.map((one) => one.publicKey).join();
  useEffect(() => {
    void refetch();
  }, [asking, account.sharing?.state, refetch]);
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
        {account.sharing?.state === "leftBehind" && <LeftBehind />}
      </Section>
      <Section title="Devices">
        {data ? (
          data.map((device) => (
            <DeviceRow
              key={device.publicKey ?? device.sessionId}
              device={device}
              isAsking={isAsking(device)}
            />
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
