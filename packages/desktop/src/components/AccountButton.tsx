import { Avatar } from "@astryxdesign/core/Avatar";
import { Button } from "@astryxdesign/core/Button";
import { DropdownMenu } from "@astryxdesign/core/DropdownMenu";
import { Icon } from "@astryxdesign/core/Icon";
import { Text } from "@astryxdesign/core/Text";
import { CircleUserRoundIcon, LogOutIcon, SmartphoneIcon } from "lucide-react";
import { signInOpen, signOut, useAccount } from "../lib/account";
import { openSettings } from "../lib/prefs";

/** All of the bottom row's space that its other buttons leave. */
const FILL = { width: "100%", justifyContent: "flex-start" };

/** The start of the sidebar's bottom row: Sign in, or who is signed in
 *  with a menu. The email is always in view, so two accounts are never
 *  mixed up. */
export function AccountButton() {
  const account = useAccount();
  // Nothing until the state is known, rather than a flash of "Sign in".
  if (account === null) return null;
  const { user, remoteControl } = account;
  if (user === null)
    return (
      <Button
        label="Sign in"
        variant="ghost"
        size="sm"
        icon={<Icon icon={CircleUserRoundIcon} size="sm" />}
        style={FILL}
        onClick={() => signInOpen.set(true)}
      />
    );
  return (
    <DropdownMenu
      button={{
        label: user.email,
        variant: "ghost",
        size: "sm",
        icon: <Avatar name={user.email} size="xsm" tooltip={false} />,
        style: FILL,
      }}
      hasChevron={false}
      placement="above"
      menuWidth={220}
      items={[
        {
          label: "Remote control",
          icon: <Icon icon={SmartphoneIcon} size="sm" />,
          endContent: (
            <Text size="sm" color="secondary">
              {remoteControl.enabled ? "On" : "Off"}
            </Text>
          ),
          onClick: () => openSettings("account"),
        },
        { type: "divider" },
        {
          label: "Sign out",
          icon: <Icon icon={LogOutIcon} size="sm" />,
          onClick: () => void signOut(),
        },
      ]}
    />
  );
}
