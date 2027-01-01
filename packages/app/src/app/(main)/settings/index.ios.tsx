import {
  Button,
  Form,
  Host,
  HStack,
  Image,
  Menu,
  Section,
  Spacer,
  Text,
} from "@expo/ui/swift-ui";
import {
  font,
  foregroundStyle,
  frame,
  lineLimit,
  padding,
  resizable,
  truncationMode,
} from "@expo/ui/swift-ui/modifiers";
import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { useQueryClient } from "@tanstack/react-query";
import type { Device } from "@thinkite/protocol";
import { Asset } from "expo-asset";
import Constants from "expo-constants";
import { router, Stack } from "expo-router";
import { Alert } from "react-native";
import { openPrivacyPolicy } from "@/components/privacy-link";
import { useDevices } from "@/hooks/use-devices";
import { useOfflineComputers } from "@/hooks/use-offline-computers";
import {
  useSetThemePreference,
  useThemePreference,
} from "@/hooks/use-theme-preference";
import { account, useAccount } from "@/lib/account-instance";
import { statusColor, useComputerClient } from "@/lib/computer-client-context";
import { computerIcon } from "@/lib/computer-icon";
import { setLanguage, useLanguage } from "@/lib/language";
import { clearLastUsedCwd } from "@/lib/last-used-cwd";
import type { ThemePref } from "@/lib/theme-preference";

/**
 * Settings root, iOS-only. Uses `@expo/ui/swift-ui` (Form, Section, Button +
 * custom label) directly instead of the universal API.
 *
 * Why not universal: universal Button on iOS always pushes a `buttonStyle()`
 * modifier (even for `variant="text"` → `buttonStyle("plain")`), which
 * overrides the Form-aware automatic style SwiftUI would otherwise pick.
 * Tested empirically: gives a chunky filled capsule for the destructive
 * action when we want a borderless Settings-style row. Going to swift-ui
 * namespace lets us hand the Button to Form raw and let the iOS list-style
 * inheritance kick in.
 *
 * Disclosure rows use `<Button>` with custom HStack label so SwiftUI's
 * Form/List provides cell highlight on tap for free, and full-row hit
 * area without needing `contentShape`. Inside Form, the auto-borderless
 * Button preserves children foreground colors (title primary, subtitle
 * gray, chevron gray).
 *
 * `index.tsx` is an Android stub that returns null — V0 is iOS-only.
 * The stub exists solely so expo-router's typed-routes generator picks
 * up `/settings` (it scans bare-extension files only, no platform suffix).
 */
export default function SettingsIndexScreen() {
  const { t } = useLingui();
  const { computer: current, connectionStatus } = useComputerClient();
  const computers = useAccount((s) => s.computers) ?? [];
  const offline = useOfflineComputers(
    computers.filter((c) => c.publicKey !== current?.publicKey),
  );
  const { data: devices = [] } = useDevices();
  const email = useAccount((s) => s.user?.email ?? "");
  const queryClient = useQueryClient();
  const version = Constants.expoConfig?.version ?? "—";

  // The computers have a row already.
  const others = devices.filter(
    ({ id }) => !computers.some((one) => one.publicKey === id),
  );

  // Wipe the persisted "last used cwd" so the next New-session lands on the
  // empty placeholder again — lets you toggle that state without a Metro
  // reload. Invalidate so live subscribers re-read null immediately.
  const onClearLastCwd = async () => {
    await clearLastUsedCwd();
    queryClient.invalidateQueries({ queryKey: ["lastUsedCwd"] });
  };

  const onSignOut = () => {
    Alert.alert(
      t`Sign out?`,
      t`Your computers stay in your account. Sign in again to use them from this phone.`,
      [
        { text: t`Cancel`, style: "cancel" },
        { text: t`Sign out`, onPress: () => void account.signOut() },
      ],
    );
  };

  return (
    <>
      <Stack.Screen options={{ title: t`Settings` }} />
      {/* Top-left Cancel — iOS HIG: dismiss/back actions on the leading
          edge, as in cwd-picker. */}
      <Stack.Toolbar placement="left">
        <Stack.Toolbar.Button
          icon="xmark"
          accessibilityLabel={t`Close`}
          onPress={() => router.back()}
        />
      </Stack.Toolbar>
      <Host style={{ flex: 1 }}>
        <Form>
          <Section title={t`General`}>
            <AppearanceMenu />
            <LanguageMenu />
          </Section>
          <Section title={t`Devices`}>
            {computers.map((computer) => (
              <Button
                key={computer.publicKey}
                onPress={() =>
                  router.push({
                    pathname: "/settings/computer",
                    params: { key: computer.publicKey },
                  })
                }
              >
                <HStack alignment="center" spacing={8}>
                  <Image
                    uiImage={Asset.fromModule(computerIcon(computer)).uri}
                    modifiers={[resizable(), frame({ width: 26, height: 26 })]}
                  />
                  {/* Without an explicit foreground style, SwiftUI Button
                      tints the title text with the current accent color
                      (system blue). `foregroundStyle("primary")` forces
                      the literal `Color.primary` (black/white auto-adapt). */}
                  <Text modifiers={[foregroundStyle("primary"), lineLimit(1)]}>
                    {computer.name}
                  </Text>
                  <Spacer />
                  {/* The one the app is on shows its connection. Another
                      only says when it cannot be reached; its page still
                      opens, to remove it. */}
                  {computer.publicKey === current?.publicKey ? (
                    <Image
                      systemName="circle.fill"
                      size={10}
                      color={statusColor(connectionStatus)}
                    />
                  ) : offline.includes(computer.publicKey) ? (
                    <Text modifiers={[foregroundStyle("#8E8E93")]}>
                      {t`Offline`}
                    </Text>
                  ) : null}
                  <Image systemName="chevron.right" size={14} color="#8E8E93" />
                </HStack>
              </Button>
            ))}
            {others.map((device) => (
              <DeviceRow key={device.id} device={device} />
            ))}
          </Section>
          <Section title={t`Account`}>
            <Button onPress={() => router.push("/settings/account")}>
              <HStack alignment="center" spacing={8}>
                <Text
                  modifiers={[
                    foregroundStyle("primary"),
                    lineLimit(1),
                    truncationMode("middle"),
                  ]}
                >
                  {email}
                </Text>
                <Spacer />
                <Image systemName="chevron.right" size={14} color="#8E8E93" />
              </HStack>
            </Button>
            <Button label={t`Sign out`} onPress={onSignOut} />
          </Section>
          <Section
            title={t`Privacy`}
            footer={
              <Text
                modifiers={[
                  font({ size: 13 }),
                  foregroundStyle("#8E8E93"),
                  padding({ top: 16 }),
                  frame({ maxWidth: Infinity }),
                ]}
              >
                {t`Version ${version}`}
              </Text>
            }
          >
            <DisclosureRow
              label={t`AI data use`}
              onPress={() => router.push("/settings/ai-data")}
            />
            <DisclosureRow
              label={t`Privacy policy`}
              icon="arrow.up.right"
              onPress={openPrivacyPolicy}
            />
          </Section>
          {/* Dev-only probe pages, relocated here from the session-list
              sidebar so the sidebar stays product-clean. Whole section is
              stripped from release builds via __DEV__ (a literal the bundler
              dead-code-eliminates). Pushes resolve at the (main) Stack level
              and present a card over this settings sheet; back returns here. */}
          {__DEV__ && (
            <Section title="Developer">
              <DisclosureRow
                label="iroh probe"
                onPress={() => router.push("/dev/iroh")}
              />
              <Button
                label="Clear last cwd (test placeholder)"
                onPress={onClearLastCwd}
              />
            </Section>
          )}
        </Form>
      </Host>
    </>
  );
}

const GRAY = "#8E8E93";

/** A phone, or a computer with an older Thinkite. */
function DeviceRow({ device }: { device: Device }) {
  const { t } = useLingui();
  const { id, name, platform, current } = device;
  const row = (
    <HStack alignment="center" spacing={8}>
      <Image
        systemName={
          platform === "iOS" || platform === "Android"
            ? "iphone"
            : "desktopcomputer"
        }
        size={18}
        color={GRAY}
        modifiers={[frame({ width: 26, height: 26 })]}
      />
      <Text modifiers={[foregroundStyle("primary"), lineLimit(1)]}>
        {name ?? t`Web browser`}
      </Text>
      <Spacer />
      {current ? (
        <Text modifiers={[foregroundStyle(GRAY)]}>{t`This phone`}</Text>
      ) : (
        <Image systemName="chevron.right" size={14} color={GRAY} />
      )}
    </HStack>
  );
  // This phone signs out below.
  if (current) return row;
  return (
    <Button
      onPress={() =>
        router.push({ pathname: "/settings/device", params: { id } })
      }
    >
      {row}
    </Button>
  );
}

/**
 * A borderless Form row with a leading title and trailing chevron — the
 * disclosure-cell shape iOS Settings uses for "tap to drill in". Same
 * Button-with-HStack-label trick as the computer rows (auto-borderless inside
 * Form, preserves child foreground colors, full-row hit area + tap
 * highlight). `foregroundStyle("primary")` keeps the title black/white
 * instead of inheriting the accent tint a bare Button title would get.
 */
function DisclosureRow({
  label,
  icon = "chevron.right",
  onPress,
}: {
  label: string;
  /** An arrow for what opens outside of Settings. */
  icon?: "chevron.right" | "arrow.up.right";
  onPress: () => void;
}) {
  return (
    <Button onPress={onPress}>
      <HStack alignment="center" spacing={8}>
        <Text modifiers={[foregroundStyle("primary")]}>{label}</Text>
        <Spacer />
        <Image systemName={icon} size={14} color="#8E8E93" />
      </HStack>
    </Button>
  );
}

const APPEARANCES: { value: ThemePref; label: MessageDescriptor }[] = [
  { value: "light", label: msg`Light` },
  { value: "dark", label: msg`Dark` },
  { value: "system", label: msg`System` },
];

/** Picking applies and persists (one `Uniwind.setTheme` flips the whole app). */
function AppearanceMenu() {
  const { t } = useLingui();
  const { data: pref = "system" } = useThemePreference();
  return (
    <ChoiceRow
      label={t`Appearance`}
      value={pref}
      options={APPEARANCES.map(({ value, label }) => ({
        value,
        label: t(label),
      }))}
      onPick={useSetThemePreference()}
    />
  );
}

function LanguageMenu() {
  const { t } = useLingui();
  return (
    <ChoiceRow
      label={t`Language`}
      value={useLanguage()}
      options={[
        { value: "system", label: t`System` },
        // Each in itself, for who can't read the other.
        { value: "en", label: "English" },
        { value: "zh", label: "中文" },
      ]}
      onPick={setLanguage}
    />
  );
}

/**
 * A setting with a few choices: its name on the left; on the right a `Menu`
 * whose trigger is ONLY the current value + up/down glyph (just that trailing
 * chunk is tappable, not the whole row). The menu has a leading checkmark on
 * the selected one (iOS's native menu-selection affordance).
 */
function ChoiceRow<T extends string>({
  label,
  value,
  options,
  onPick,
}: {
  label: string;
  value: T;
  options: { value: T; label: string }[];
  onPick: (value: T) => void;
}) {
  return (
    <HStack alignment="center" spacing={8}>
      <Text modifiers={[foregroundStyle("primary")]}>{label}</Text>
      <Spacer />
      <Menu
        label={
          <HStack alignment="center" spacing={4}>
            {/* iOS 26 SwiftUI Menu clips a dynamic-width label for ~1 frame
                on mount (expo/expo#44579 — an OS Menu bug, not Expo). Reserve
                width for the longest option and trailing-align so
                the value sits flush against the chevron and never clips.
                ~60pt covers it at body size. */}
            <Text
              modifiers={[
                foregroundStyle("#8E8E93"),
                frame({ minWidth: 60, alignment: "trailing" }),
              ]}
            >
              {options.find((o) => o.value === value)?.label}
            </Text>
            <Image
              systemName="chevron.up.chevron.down"
              size={12}
              color="#8E8E93"
            />
          </HStack>
        }
      >
        {options.map((o) => (
          <Button
            key={o.value}
            label={o.label}
            systemImage={o.value === value ? "checkmark" : undefined}
            onPress={() => onPick(o.value)}
          />
        ))}
      </Menu>
    </HStack>
  );
}
