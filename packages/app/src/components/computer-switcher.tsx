import {
  Circle,
  Host,
  Image,
  Menu,
  Section,
  Text,
  Toggle,
  ZStack,
} from "@expo/ui/swift-ui";
import {
  accessibilityLabel,
  disabled,
  foregroundStyle,
  frame,
  glassEffect,
  offset,
  menuOrder,
  resizable,
} from "@expo/ui/swift-ui/modifiers";
import { useLingui } from "@lingui/react/macro";
import type { Computer } from "@thinkite/protocol";
import { Asset } from "expo-asset";
import { router } from "expo-router";
import { useColorScheme } from "react-native";
import { useOfflineComputers } from "@/hooks/use-offline-computers";
import { account, useAccount } from "@/lib/account-instance";
import {
  statusColor,
  statusLabel,
  useComputerClient,
} from "@/lib/computer-client-context";
import { computerIcon, offlineComputerIcon } from "@/lib/computer-icon";

/** Of the sidebar's three buttons. */
export const SIDEBAR_BUTTON_HEIGHT = 44;

/**
 * The computer the app is on, as a round button: its icon in its color, and
 * a dot for the connection. Tapping it names the account's computers and
 * switches between them; those that cannot be reached are grayed out.
 * Adding and removing them is in Settings.
 */
export function ComputerSwitcher() {
  const { t } = useLingui();
  const { computer, connectionStatus } = useComputerClient();
  const computers = useAccount((s) => s.computers) ?? [];
  const offline = useOfflineComputers(
    computers.filter((c) => c.publicKey !== computer?.publicKey),
  );
  const scheme = useColorScheme();
  if (computer === null) return null;

  const switchTo = ({ publicKey }: Computer) => {
    if (publicKey === computer.publicKey) return;
    // Off the open session first: it is this computer's. The drawer stays
    // open, on the other one's sessions.
    router.replace("/");
    void account.select(publicKey);
  };

  return (
    <Host matchContents>
      <Menu
        modifiers={[
          // The list's own order: near the bottom edge it would be reversed.
          menuOrder("fixed"),
          accessibilityLabel(
            t`Computer: ${computer.name}, ${t(statusLabel(connectionStatus))}`,
          ),
        ]}
        label={
          <ZStack>
            <Image
              uiImage={Asset.fromModule(computerIcon(computer)).uri}
              modifiers={[
                resizable(),
                frame({ width: 26, height: 26 }),
                frame({
                  width: SIDEBAR_BUTTON_HEIGHT,
                  height: SIDEBAR_BUTTON_HEIGHT,
                }),
                glassEffect({
                  glass: { variant: "regular", interactive: true },
                  shape: "circle",
                }),
              ]}
            />
            {/* On the rim, with a ring of the drawer's color around it. */}
            <Circle
              modifiers={[
                foregroundStyle(scheme === "dark" ? "#000000" : "#FFFFFF"),
                frame({ width: 14, height: 14 }),
                offset({ x: 15, y: 15 }),
              ]}
            />
            <Circle
              modifiers={[
                foregroundStyle(statusColor(connectionStatus)),
                frame({ width: 10, height: 10 }),
                offset({ x: 15, y: 15 }),
              ]}
            />
          </ZStack>
        }
      >
        <Section title={t`Computers`}>
          {computers.map((c) => {
            const isOffline = offline.includes(c.publicKey);
            const icon = isOffline ? offlineComputerIcon(c) : computerIcon(c);
            return (
              <Toggle
                key={c.publicKey}
                isOn={c.publicKey === computer.publicKey}
                onIsOnChange={() => switchTo(c)}
                modifiers={[disabled(isOffline)]}
              >
                <Image uiImage={Asset.fromModule(icon).uri} />
                <Text>{c.name}</Text>
              </Toggle>
            );
          })}
        </Section>
      </Menu>
    </Host>
  );
}
