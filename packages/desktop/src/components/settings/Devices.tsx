import { useQuery } from "@tanstack/react-query";
import { UserRoundIcon } from "lucide-react";
import { useState } from "react";
import { ErrorLine } from "@/components/ErrorLine";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
  type Device,
  removeDevice,
  signInOpen,
  signOut,
  useAccount,
  useDevices,
} from "@/lib/account";
import { ComputerContext, computerOf, useComputer } from "@/lib/computers";
import { type DeviceSettings, deviceSettings } from "@/lib/prefs";
import { ConfirmButton, messageOf, Row, Section } from "./parts";
import { Shell } from "./Shell";

// The devices of the account, each computer with its own settings. Those of
// another computer are its own server's, so they are there while it is.

function RemoveButton({
  device: { id, name },
  onError,
}: {
  device: Device;
  onError: (message: string | null) => void;
}) {
  const shown = name ?? "this browser";
  return (
    <ConfirmButton
      variant="outline"
      aria-label={`Remove ${shown}`}
      confirm={{
        title: "Remove this device?",
        description: `This signs ${shown} out of your account.`,
        action: "Remove",
        onConfirm: () => {
          onError(null);
          removeDevice(id).catch((err: unknown) => onError(messageOf(err)));
        },
      }}
    >
      Remove
    </ConfirmButton>
  );
}

const signedIn = ({ createdAt }: Device) =>
  `Signed in ${new Date(createdAt).toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
  })}`;

type Status = "Connecting" | "Online" | "Offline";

/** Another device, which can be removed. */
function DeviceRow({
  device,
  name,
  status,
}: {
  device: Device;
  name: string;
  /** Unknown for a phone. */
  status?: Status;
}) {
  const [error, setError] = useState<string | null>(null);
  const isOnline = status === "Online";
  return (
    <Row
      title={
        <>
          {name}
          {status && (
            <Badge variant={isOnline ? "secondary" : "outline"}>
              {isOnline && (
                <span className="size-1.5 rounded-full bg-emerald-600 dark:bg-emerald-400" />
              )}
              {status}
            </Badge>
          )}
        </>
      }
      description={signedIn(device)}
      footer={error !== null && <ErrorLine message={error} />}
    >
      <RemoveButton device={device} onError={setError} />
    </Row>
  );
}

function Parts({ isOff = false }: { isOff?: boolean }) {
  const { id: computer } = useComputer();
  const open = (part: DeviceSettings["part"]) => () =>
    deviceSettings.set({ computer, part });
  return (
    <>
      <Row title="Models" isOff={isOff} onClick={open("models")} />
      <Row title="Extensions" isOff={isOff} onClick={open("extensions")} />
      <Shell isOff={isOff} />
    </>
  );
}

/** Another computer, whose settings can be changed while it answers. */
function OtherComputer({ device }: { device: Device }) {
  const computer = computerOf(device.id);
  const { data: status = "Connecting" } = useQuery({
    queryKey: ["online", device.id],
    queryFn: () =>
      computer.client.info().then(
        (): Status => "Online",
        (): Status => "Offline",
      ),
    refetchInterval: 10_000,
  });
  return (
    <ComputerContext value={computer}>
      <Section>
        <DeviceRow
          device={device}
          name={device.name ?? "Computer"}
          status={status}
        />
        <Parts isOff={status !== "Online"} />
      </Section>
    </ComputerContext>
  );
}

function Account() {
  const account = useAccount();
  const [isLeaving, setLeaving] = useState(false);
  if (account === null) return null;
  if (account.user === null)
    return (
      <Row
        icon={<UserRoundIcon />}
        title="Account"
        description={
          account.wasTurnedOut
            ? "This Mac was signed out from another device"
            : "Sign in on your devices to use them together"
        }
      >
        <Button size="sm" onClick={() => signInOpen.set(true)}>
          Sign in
        </Button>
      </Row>
    );
  return (
    <Row
      icon={<UserRoundIcon />}
      title={account.user.email}
      description="Your devices can use each other's chats"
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
  );
}

export function Devices() {
  const { data: devices = [], error } = useDevices(true);
  const here = devices.find((device) => device.current);
  const others = devices
    .filter((device) => !device.current)
    .toSorted((a, b) => Number(b.isComputer) - Number(a.isComputer));
  return (
    <>
      <Section>
        <Account />
      </Section>
      <ComputerContext value={computerOf(null)}>
        <Section>
          <Row
            title={
              here?.name ? (
                <>
                  {here.name} <Badge variant="secondary">This Mac</Badge>
                </>
              ) : (
                "This Mac"
              )
            }
          />
          <Parts />
        </Section>
      </ComputerContext>
      {others.map((device) =>
        device.isComputer ? (
          <OtherComputer key={device.id} device={device} />
        ) : (
          <Section key={device.id}>
            <DeviceRow device={device} name={device.name ?? "Web browser"} />
          </Section>
        ),
      )}
      {error && <ErrorLine message={error.message} />}
    </>
  );
}
