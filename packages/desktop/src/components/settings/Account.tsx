import type { Device } from "@thinkite/protocol";
import { SmartphoneIcon } from "lucide-react";
import { useState } from "react";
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
            : "Sign in here and on your phone with the same account."}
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

function DeviceRow({ device }: { device: Device }) {
  const [error, setError] = useState<string | null>(null);
  const name = device.name ?? "Web browser";
  const details = [
    device.current ? "This Mac" : device.platform,
    `Signed in ${dayOf(device.createdAt)}`,
  ];
  return (
    <Row
      title={name}
      description={details.filter(Boolean).join(" · ")}
      footer={error !== null && <ErrorLine message={error} />}
    >
      {/* This Mac signs out above. */}
      {!device.current && (
        <ConfirmButton
          variant="outline"
          aria-label={`Remove ${name}`}
          confirm={{
            title: "Remove this device?",
            description: `${name} is signed out of your account and can't use your computers any more.`,
            action: "Remove",
            onConfirm: () => {
              setError(null);
              removeDevice(device.id).catch((err: unknown) =>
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

function SignedIn({ email }: { email: string }) {
  const { data, error } = useDevices(email);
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
          data.map((device) => <DeviceRow key={device.id} device={device} />)
        ) : (
          <Note>{error ? error.message : "Loading…"}</Note>
        )}
      </Section>
    </>
  );
}

export function Account() {
  // Another device can sign this Mac out while the page is open.
  const account = useAccount();
  if (account === null) return <Spinner />;
  return account.user === null ? (
    <SignIn wasTurnedOut={account.wasTurnedOut} />
  ) : (
    <SignedIn email={account.user.email} />
  );
}
