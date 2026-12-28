import { useQuery } from "@tanstack/react-query";
import { connectedOf } from "@thinkite/client";
import { type ReactNode, useState } from "react";
import { ErrorLine } from "@/components/ErrorLine";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import { Button } from "@/components/ui/button";
import { ItemGroup } from "@/components/ui/item";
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
import { integrationsQuery } from "@/lib/models";
import { type DeviceSettings, deviceSettings } from "@/lib/prefs";
import { useMcpServers, useSkills } from "./Extensions";
import { ConfirmButton, messageOf, Note, Row, Section } from "./parts";
import { Shell } from "./Shell";

// The devices of the account, each computer with its own settings. Those of
// another computer are its own server's, so they are there while it is.

/** This Mac in the accordion, whose values can't be null. */
export const HERE = "here";

const count = (n: number, what: string) =>
  `${n === 0 ? "No" : n} ${what}${n === 1 ? "" : "s"}`;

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

/** A device, which can be removed. */
function DeviceRow({ title, device }: { title: string; device: Device }) {
  const [error, setError] = useState<string | null>(null);
  return (
    <Row
      title={title}
      description={signedIn(device)}
      footer={error !== null && <ErrorLine message={error} />}
    >
      <RemoveButton device={device} onError={setError} />
    </Row>
  );
}

function Parts() {
  const computer = useComputer();
  const { data: providers } = useQuery(integrationsQuery(computer));
  const servers = useMcpServers().data;
  const skills = useSkills().data;
  const open = (part: DeviceSettings["part"]) => () =>
    deviceSettings.set({ computer: computer.id, part });
  return (
    <>
      <Row
        title="Models"
        description={
          providers && count(connectedOf(providers).length, "provider")
        }
        onClick={open("models")}
      />
      <Row
        title="Extensions"
        description={
          servers &&
          skills &&
          `${count(servers.project.length + servers.everywhere.length, "MCP server")}, ${count(skills.project.length + skills.everywhere.length, "skill")}`
        }
        onClick={open("extensions")}
      />
      <Shell />
    </>
  );
}

/** The settings of another computer once it answers. */
function Reached({ children }: { children: ReactNode }) {
  const { id, client } = useComputer();
  const { isPending, error } = useQuery({
    queryKey: ["reached", id],
    queryFn: () => client.info(),
    retry: false,
    gcTime: 0,
  });
  if (isPending) return <Note>Connecting…</Note>;
  return error ? <Note>Can't reach this computer</Note> : children;
}

/** `device` is unknown for this Mac without an account. */
function Computer({
  id,
  name,
  about,
  device,
}: {
  id: string | null;
  name: string;
  about?: string | undefined;
  device?: Device | undefined;
}) {
  return (
    <AccordionItem value={id ?? HERE}>
      <AccordionTrigger>
        <span>
          {name}
          {about && (
            <span className="ml-2 font-normal text-muted-foreground">
              {about}
            </span>
          )}
        </span>
      </AccordionTrigger>
      <AccordionContent>
        <ComputerContext value={computerOf(id)}>
          <ItemGroup className="gap-0! overflow-hidden rounded-2xl border bg-background">
            {id === null ? (
              <Parts />
            ) : (
              <Reached>
                <Parts />
              </Reached>
            )}
            {id !== null && device && (
              <DeviceRow title="Account" device={device} />
            )}
          </ItemGroup>
        </ComputerContext>
      </AccordionContent>
    </AccordionItem>
  );
}

function Account() {
  const account = useAccount();
  const [isLeaving, setLeaving] = useState(false);
  if (account === null) return null;
  if (account.user === null)
    return (
      <Row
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

/** `opened` is the computer whose settings show, for the way back to them. */
export function Devices({
  opened,
  onOpen,
}: {
  opened: string[];
  onOpen: (opened: string[]) => void;
}) {
  const { data: devices = [], error } = useDevices(true);
  const here = devices.find((device) => device.current);
  const others = devices.filter((device) => !device.current);
  return (
    <>
      <Accordion value={opened} onValueChange={onOpen}>
        <Computer
          id={null}
          name={here?.name ?? "This Mac"}
          about={here?.name ? "This Mac" : undefined}
        />
        {others.map((device) =>
          device.isComputer ? (
            <Computer
              key={device.id}
              id={device.id}
              name={device.name ?? "Computer"}
              about={device.platform ?? undefined}
              device={device}
            />
          ) : (
            <DeviceRow
              key={device.id}
              title={device.name ?? "Web browser"}
              device={device}
            />
          ),
        )}
      </Accordion>
      {error && <ErrorLine message={error.message} />}
      <Section>
        <Account />
      </Section>
    </>
  );
}
