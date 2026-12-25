import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Button } from "@astryxdesign/core/Button";
import { Switch } from "@astryxdesign/core/Switch";
import { useToast } from "@astryxdesign/core/Toast";
import type { Device } from "@thinkite/protocol";
import { useState } from "react";
import {
  type AccountStatus,
  setRemoteControl,
  signInOpen,
  signOut,
  signOutDevice,
  useAccount,
  useDevices,
} from "../../lib/account";
import { Note, Row, Section } from "./parts";

// Settings › Account: who is signed in, whether their other devices may
// use this Mac, and where else the account is signed in. Signing in itself
// is the one dialog the sidebar opens too (SignInDialog).

const messageOf = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

/** What the switch does, or what keeps it from doing so. */
function remoteControlNote({
  user,
  remoteControl: rc,
  notice,
}: AccountStatus): string {
  if (user === null) return "Sign in to use this Mac from another device";
  if (!rc.available) return "Not available right now. Try restarting Thinkite";
  if (notice === "removed_elsewhere")
    return "Turned off from another device. Turn it on here to use it again";
  if (rc.enabled && !rc.listening)
    return "Devices can't connect right now. Turn it off and on again";
  return "Work with agents on this Mac from another device";
}

function RemoteControl({ account }: { account: AccountStatus }) {
  const showToast = useToast();
  const { user, remoteControl: rc } = account;
  // Shows the position asked for while the service answers.
  const [asked, setAsked] = useState<boolean | null>(null);
  const change = (next: boolean) => {
    setAsked(next);
    setRemoteControl(next)
      .catch((err: unknown) =>
        showToast({ body: messageOf(err), type: "error" }),
      )
      .finally(() => setAsked(null));
  };
  return (
    <Section title="Remote control">
      <Row
        title="Allow remote control"
        description={remoteControlNote(account)}
      >
        <Switch
          label="Allow remote control"
          isLabelHidden
          value={asked ?? rc.enabled}
          isDisabled={user === null || !rc.available || asked !== null}
          onChange={change}
        />
      </Row>
    </Section>
  );
}

const signedInOn = (device: Device) =>
  `Signed in ${new Date(device.createdAt).toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
  })}`;

function Devices() {
  const showToast = useToast();
  const { data, error } = useDevices(true);
  const [confirm, setConfirm] = useState<Device | null>(null);
  const [busy, setBusy] = useState(false);
  const nameOf = (device: Device) => device.name ?? "Unknown device";

  const remove = async (device: Device) => {
    setBusy(true);
    try {
      await signOutDevice(device.id);
      setConfirm(null);
    } catch (err) {
      showToast({ body: messageOf(err), type: "error" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Section title="Signed-in devices">
        {data ? (
          data.devices.map((device) => (
            <Row
              key={device.id}
              title={nameOf(device)}
              description={
                device.platform
                  ? `${device.platform} · ${signedInOn(device)}`
                  : signedInOn(device)
              }
            >
              {/* This Mac signs out above. */}
              {device.current ? null : (
                <Button
                  label="Revoke"
                  aria-label={`Revoke ${nameOf(device)}`}
                  variant="secondary"
                  size="sm"
                  onClick={() => setConfirm(device)}
                />
              )}
            </Row>
          ))
        ) : (
          <Note text={error ? error.message : "Loading…"} />
        )}
      </Section>
      <AlertDialog
        isOpen={confirm !== null}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
        title={confirm ? `Revoke ${nameOf(confirm)}?` : ""}
        // The credential it holds is good for ten minutes and is checked
        // without the service.
        description="It is signed out of your account and needs a new code to sign in again. If it is connected to one of your computers now, that can last up to 10 more minutes."
        actionLabel="Revoke"
        isActionLoading={busy}
        onAction={() => confirm && void remove(confirm)}
      />
    </>
  );
}

export function Account() {
  // The switch can go off from another device while the page is open.
  const account = useAccount(5_000);
  const [leaving, setLeaving] = useState(false);
  if (account === null) return <Note text="Loading…" />;
  const { user, notice } = account;
  return (
    <>
      <Section title="Account">
        {user === null ? (
          <Row
            key="signed-out"
            title="Not signed in"
            description={
              notice === "signed_out_elsewhere"
                ? "This Mac was signed out from another device, or the sign-in expired"
                : "Only remote control needs an account"
            }
          >
            <Button
              label="Sign in"
              variant="primary"
              size="sm"
              onClick={() => signInOpen.set(true)}
            />
          </Row>
        ) : (
          // Keyed, so the focus the sign-in dialog hands back to its button
          // doesn't land on this one, where Enter would sign out again.
          <Row
            key="signed-in"
            title={user.email}
            description="Signed in on this Mac"
          >
            <Button
              label="Sign out"
              variant="secondary"
              size="sm"
              isLoading={leaving}
              onClick={() => {
                setLeaving(true);
                void signOut().finally(() => setLeaving(false));
              }}
            />
          </Row>
        )}
      </Section>
      <RemoteControl account={account} />
      {user === null ? null : <Devices />}
    </>
  );
}
