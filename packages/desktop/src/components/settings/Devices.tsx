import { i18n } from "@lingui/core";
import { msg, t } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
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
  const { t } = useLingui();
  const shown = name ?? t`this browser`;
  return (
    <ConfirmButton
      variant="outline"
      aria-label={t`Remove ${shown}`}
      confirm={{
        title: t`Remove this device?`,
        description: t`This signs ${shown} out of your account.`,
        action: t`Remove`,
        onConfirm: () => {
          onError(null);
          removeDevice(id).catch((err: unknown) => onError(messageOf(err)));
        },
      }}
    >
      <Trans>Remove</Trans>
    </ConfirmButton>
  );
}

function signedIn({ createdAt }: Device): string {
  const date = new Date(createdAt).toLocaleDateString(i18n.locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
  return t`Signed in ${date}`;
}

const STATUS = {
  connecting: msg`Connecting`,
  online: msg`Online`,
  offline: msg`Offline`,
};
type Status = keyof typeof STATUS;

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
  const isOnline = status === "online";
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
              {t(STATUS[status])}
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
  const { t } = useLingui();
  const { id: computer } = useComputer();
  const open = (part: DeviceSettings["part"]) => () =>
    deviceSettings.set({ computer, part });
  return (
    <>
      <Row title={t`Models`} isOff={isOff} onClick={open("models")} />
      <Row title={t`Extensions`} isOff={isOff} onClick={open("extensions")} />
      <Shell isOff={isOff} />
    </>
  );
}

/** Another computer, whose settings can be changed while it answers. */
function OtherComputer({ device }: { device: Device }) {
  const { t } = useLingui();
  const computer = computerOf(device.id);
  const { data: status = "connecting" } = useQuery({
    queryKey: ["online", device.id],
    queryFn: () =>
      computer.client.info().then(
        (): Status => "online",
        (): Status => "offline",
      ),
    refetchInterval: 10_000,
  });
  return (
    <ComputerContext value={computer}>
      <Section>
        <DeviceRow
          device={device}
          name={device.name ?? t`Computer`}
          status={status}
        />
        <Parts isOff={status !== "online"} />
      </Section>
    </ComputerContext>
  );
}

function Account() {
  const { t } = useLingui();
  const account = useAccount();
  const [isLeaving, setLeaving] = useState(false);
  if (account === null) return null;
  if (account.user === null)
    return (
      <Row
        icon={<UserRoundIcon />}
        title={t`Account`}
        description={
          account.wasTurnedOut
            ? t`This Mac was signed out from another device`
            : t`Sign in on your devices to use them together`
        }
      >
        <Button size="sm" onClick={() => signInOpen.set(true)}>
          <Trans>Sign in</Trans>
        </Button>
      </Row>
    );
  return (
    <Row
      icon={<UserRoundIcon />}
      title={account.user.email}
      description={t`Your devices can use each other's chats`}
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
        <Trans>Sign out</Trans>
      </Button>
    </Row>
  );
}

export function Devices() {
  const { t } = useLingui();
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
                  {here.name}{" "}
                  <Badge variant="secondary">
                    <Trans>This Mac</Trans>
                  </Badge>
                </>
              ) : (
                t`This Mac`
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
            <DeviceRow device={device} name={device.name ?? t`Web browser`} />
          </Section>
        ),
      )}
      {error && <ErrorLine message={error.message} />}
    </>
  );
}
