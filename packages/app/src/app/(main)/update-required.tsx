import { Host, Icon } from "@expo/ui";
import { useLingui } from "@lingui/react/macro";
import { Linking, PlatformColor, Pressable, Text, View } from "react-native";
import { CtaButton } from "@/components/cta-button";
import { account } from "@/lib/account-instance";
import { useComputerClient } from "@/lib/computer-client-context";

// Website redirect, not a hardcoded App Store id — the site can point at
// TestFlight today and the store listing later without an app release.
const IOS_UPDATE_URL = "https://thinkite.dev/ios";

/**
 * `/update-required` — protocol-mismatch gate (only reachable while
 * `protocolError` is set; see `(main)/_layout.tsx` for why this is
 * a route gate and not a banner).
 *
 * One route for both directions in V0; the copy + primary action branch
 * on `protocolError.outdatedSide`:
 *
 *   - `"app"`    → this app is too old. Primary = open the update page
 *     (the one direction we can never self-heal — iOS apps can't update
 *     themselves). Conceptually this branch is the screen's terminal
 *     identity: in a multi-computer future, the `"computer"` branch leaves
 *     the route gate (per-computer badge + computer self-update) and this
 *     route narrows to the app-outdated force-update screen.
 *   - `"computer"` → the Mac app is too old. Primary = Try Again, for
 *     after the user updates the Mac side (menu bar → Check for
 *     updates). Becomes a transient "Mac is updating…" state once
 *     computer self-update-on-mismatch lands.
 *   - `"unknown"` → no usable computer version (shouldn't happen against
 *     a real computer) — neutral both-sides copy, Retry.
 *
 * RN owns layout/text/theming; only the buttons are `@expo/ui`.
 */
export default function UpdateRequiredRoute() {
  const { t } = useLingui();
  const { protocolError, computer, isLoading, reset } = useComputerClient();

  // Guard-unmount race: the route can render one frame after a successful
  // retry cleared the error. Render nothing; the gate is about to flip.
  if (!protocolError) return null;

  const side = protocolError.outdatedSide;

  return (
    <View className="flex-1 bg-white dark:bg-black px-6 pb-safe-offset-4 pt-safe">
      <View className="flex-1 justify-center">
        <Host matchContents style={{ alignSelf: "flex-start" }}>
          <Icon
            name="arrow.up.circle"
            size={56}
            color={PlatformColor("systemBlue")}
          />
        </Host>
        <Text className="mt-4 text-3xl font-bold text-black dark:text-white">
          {t`Update Required`}
        </Text>
        <Text className="mt-2 text-base text-gray-500 dark:text-gray-400">
          {protocolError.message}
        </Text>
        {computer ? (
          <Text className="mt-1 text-sm text-gray-500 dark:text-gray-400">
            {computer.name}
          </Text>
        ) : null}
        {/* Diagnostics footnote — protocol (wire) versions, not marketing
            versions. Useful in a bug report screenshot. */}
        <Text className="mt-3 text-xs text-gray-400 dark:text-gray-500">
          {t`App protocol ${protocolError.appProtocolVersion} · Computer protocol ${protocolError.computerProtocolVersion ?? t`unknown`}`}
        </Text>
      </View>

      {side === "computer" ? (
        <Text className="mb-3 text-sm text-gray-500 dark:text-gray-400 text-center">
          {t`On a Mac: Thinkite in the menu bar → About Thinkite → Check for updates.`}
        </Text>
      ) : null}

      <View className="gap-2">
        {side === "app" ? (
          <CtaButton
            label={t`Get the Update`}
            onPress={() => void Linking.openURL(IOS_UPDATE_URL)}
          />
        ) : null}
        <CtaButton
          label={t`Try Again`}
          secondary={side === "app"}
          busy={isLoading}
          onPress={reset}
        />
      </View>

      {/* Without it a user with another, updated computer is stuck here. */}
      <Pressable
        onPress={() => void account.select(null)}
        hitSlop={8}
        className="mt-4 self-center"
      >
        <Text className="text-sm text-gray-500 dark:text-gray-400">
          {t`Use another computer`}
        </Text>
      </Pressable>
    </View>
  );
}
