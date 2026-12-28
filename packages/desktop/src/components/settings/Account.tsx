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
import {
  type AccountDevice,
  type Asking,
  checkAccount,
  letInOpen,
  removeDevice,
  signInOpen,
  signOut,
  useAccount,
  useDevices,
} from "@/lib/account";
import { ConfirmButton, messageOf, Note, Row, Section } from "./parts";

function SignIn({ wasTurnedOut }: { wasTurnedOut: boolean }) {
  return (
    // At the top: the dialog opens with its own buttons where the middle is,
    // and the pointer would be on one of them.
    <Empty className="justify-start pt-4">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <SmartphoneIcon />
        </EmptyMedia>
        <EmptyTitle>Use this Mac from your phone</EmptyTitle>
        <EmptyDescription>
          {wasTurnedOut
            ? "This Mac was signed out from another device."
            : "Sign in here and on your phone. Your devices can also share your API keys."}
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button onClick={() => signInOpen.set(true)}>Sign in</Button>
      </EmptyContent>
    </Empty>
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
    ? `Signed in ${dayOf(device.createdAt)}`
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

function SignedIn({ email, waiting }: { email: string; waiting: Asking[] }) {
  const { data, error, refetch } = useDevices(true);
  const isAsking = (device: AccountDevice) =>
    waiting.some((one) => one.publicKey === device.publicKey);
  useEffect(() => {
    const timer = setInterval(
      () =>
        void checkAccount()
          .then(() => refetch())
          .catch(() => {}),
      CHECK_MS,
    );
    return () => clearInterval(timer);
  }, [refetch]);
  const [isLeaving, setLeaving] = useState(false);
  return (
    <>
      <Section>
        <Row
          title={email}
          description="Your devices can work on this Mac while you are signed in"
        >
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
      </Section>
      <Section title="Devices">
        {data ? (
          data.map((device) => (
            <DeviceRow
              key={device.id}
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
  // Another device can sign this Mac out while the page is open.
  const account = useAccount(5_000);
  if (account === null) return <Spinner />;
  return account.user === null ? (
    <SignIn wasTurnedOut={account.wasTurnedOut} />
  ) : (
    <SignedIn
      email={account.user.email}
      waiting={account.sharing?.waiting ?? []}
    />
  );
}
